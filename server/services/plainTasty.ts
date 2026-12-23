// Tasty selects tests by their full, dot-separated names. Equal names cannot
// be selected independently. Keep one row per name and combine its results.
interface TastyName {
  fullName: string;
  count: number;
}

export interface TastyCase extends TastyName {
  id: string;
  group: string[];
  name: string;
}

export interface TastyResult extends TastyCase {
  passed: boolean;
  time: number;
  failureMessage?: string;
}

type Outcome = Omit<TastyResult, 'id'>;

function parseOutput(stdout: string): Map<string, Outcome> {
  const lines = stdout.trimEnd().split(/\r?\n/);
  const summary = lines.pop()?.match(/^(?:All (\d+) tests passed|(\d+) out of (\d+) tests failed)(?: \([\d.]+s\))?$/);
  if (!summary) throw new Error('Missing Tasty summary. Expected the standard console reporter.');
  const total = Number(summary[1] ?? summary[3]);
  const failures = Number(summary[2] ?? 0);
  if (!total) throw new Error('Tasty ran no tests. Refresh the test tree.');

  const groups: string[] = [];
  const results = new Map<string, Outcome>();
  let seen = 0;
  let failed = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const depth = indent / 2;
    if (!Number.isInteger(depth) || depth > groups.length) continue;
    const match = line.trimStart().match(/^(.+):\s+(OK|FAIL)(?: \((\d+(?:\.\d+)?)s\))?\s*$/);
    if (!match) {
      groups.splice(depth, groups.length, line.trimStart());
      continue;
    }

    groups.length = depth;
    const [, name, status, seconds] = match;
    const fullName = [...groups, name].join('.');
    const result = results.get(fullName) ?? {
      fullName, name, group: [...groups], count: 0, time: 0, passed: true,
    };
    result.count++;
    result.time += Math.round(Number(seconds ?? 0) * 1000);
    seen++;

    // HUnit diagnostics and QuickCheck descriptions are indented under
    // the leaf. Do not interpret text such as "expected: OK" as another test.
    const start = i + 1;
    while (i + 1 < lines.length && (!lines[i + 1].trim() || lines[i + 1].startsWith(' '.repeat(indent + 1)))) i++;
    if (status === 'FAIL') {
      failed++;
      result.passed = false;
      const details = lines.slice(start, i + 1).map(s => s.slice(indent + 2)).join('\n').trimEnd();
      result.failureMessage = [result.failureMessage, details || line.trim()].filter(Boolean).join('\n\n');
    }
    results.set(fullName, result);
  }

  if (seen !== total || failed !== failures) {
    throw new Error('Tasty output does not match the test count or failures in its summary.');
  }
  return results;
}

export class PlainTasty {
  private names = new Map<string, string>();
  private nextId = 0;

  // Preserve IDs on rescan and never recycle a removed name's ID.
  private catalog<T extends TastyName>(cases: T[]): Array<T & { id: string }> {
    const previous = new Map([...this.names].map(([id, name]) => [name, id]));
    this.names.clear();
    return cases.map(item => {
      const id = previous.get(item.fullName) ?? String(this.nextId++);
      this.names.set(id, item.fullName);
      return { ...item, id };
    });
  }

  list(stdout: string): TastyCase[] {
    const names = new Map<string, number>();
    for (const name of stdout.split(/\r?\n/)) {
      if (name.trim()) names.set(name, (names.get(name) ?? 0) + 1);
    }
    if (!names.size) throw new Error('Tasty listed no tests.');
    return this.catalog([...names].map(([fullName, count]) => {
      const group = fullName.split('.');
      return { fullName, count, name: group.pop()!, group };
    }));
  }

  private lookup(id: string): string {
    const name = this.names.get(id);
    if (!name) throw new Error('Unknown Tasty test. Refresh the test tree.');
    return name;
  }

  pattern(ids: string[]): string {
    if (!ids.length) throw new Error('Empty Tasty selection.');
    return [...new Set(ids)].map(id => '($0 == ' + JSON.stringify(this.lookup(id)) + ')').join(' || ');
  }

  // A full run supplies its own tree. A partial run must never replace it.
  results(stdout: string, ids?: string[]): TastyResult[] {
    const results = parseOutput(stdout);
    if (!ids) return this.catalog([...results.values()]);
    const selection = new Set(ids);
    if (results.size !== selection.size) throw new Error('Tasty selection changed. Refresh the test tree.');
    return [...selection].map(id => {
      const item = results.get(this.lookup(id));
      if (!item) throw new Error('Tasty selection changed. Refresh the test tree.');
      return { ...item, id };
    });
  }
}
