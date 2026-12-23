# Check names only. Forcing the actual derivations or walking unrelated outputs
# can be expensive in haskell.nix projects. Targets arrive as data, never code.
let
  outputs = (builtins.getFlake (builtins.getEnv "PWD")).outputs;
  system = builtins.currentSystem;
  targets = builtins.fromJSON (builtins.getEnv "PBT_TARGETS");
  hasTarget = name: builtins.any (set: builtins.hasAttr name set) [
    (outputs.apps.${system} or {})
    (outputs.packages.${system} or {})
    (outputs.legacyPackages.${system} or {})
    outputs
  ];
  hasShell = outputs ? devShells.${system}.default || outputs ? devShell.${system};
  resolve = name: {
    inherit name;
    value = if hasTarget name then "run" else if hasShell then "develop" else null;
  };
in builtins.listToAttrs (map resolve targets)
