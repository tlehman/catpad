{
  description = "catpad: category theory notepad. Dev shell with the tools run.sh needs.";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "aarch64-darwin" "x86_64-darwin" "x86_64-linux" "aarch64-linux" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in {
      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = [ pkgs.bun pkgs.tectonic pkgs.poppler-utils pkgs.elan ]
            ++ pkgs.lib.optional pkgs.stdenv.isLinux pkgs.bubblewrap;
        };
      });
    };
}
