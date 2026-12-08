{
  description = "A reliable testing environment";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils, ... }:
    flake-utils.lib.eachSystem [ "aarch64-darwin" "x86_64-linux" "aarch64-linux" ]
      (system: let
        pkgs = nixpkgs.legacyPackages.${system};

        leftovers-version = {
          "selected" = "v0.70.0";
        };
        leftovers-prep = {
          "aarch64-darwin" = {
            "url" = "https://github.com/genevieve/leftovers/releases/download/${leftovers-version.selected}/leftovers-${leftovers-version.selected}-darwin-arm64";
            "sha" = "sha256-Tw7G538RYZrwIauN7kI68u6aKS4d/0Efh+dirL/kzoM=";
          };
          "x86_64-linux" = {
            "url" = "https://github.com/genevieve/leftovers/releases/download/${leftovers-version.selected}/leftovers-${leftovers-version.selected}-linux-amd64";
            "sha" = "sha256-D2OPjLlV5xR3f+dVHu0ld6bQajD5Rv9GLCMCk9hXlu8=";
          };
          # linux container running on darwin, actual arm linux isn't in the artifacts
          "aarch64-linux" = {
            "url" = "https://github.com/genevieve/leftovers/releases/download/${leftovers-version.selected}/leftovers-${leftovers-version.selected}-darwin-arm64";
            "sha" = "sha256-Tw7G538RYZrwIauN7kI68u6aKS4d/0Efh+dirL/kzoM=";
          };
        };
        leftovers = pkgs.stdenv.mkDerivation {
          name = "leftovers-${leftovers-version.selected}";
          src = pkgs.fetchurl {
            url = leftovers-prep."${system}".url;
            sha256 = leftovers-prep."${system}".sha;
          };
          phases = [ "installPhase" ];
          installPhase = ''
            mkdir -p $out/bin
            cp $src $out/bin/leftovers
            chmod +x $out/bin/leftovers
          '';
        };

        terraform-version = {
          "selected" = "1.17.2";
        };
        terraform-prep = {
          "aarch64-darwin" = {
            "url" = "https://releases.hashicorp.com/terraform/${terraform-version.selected}/terraform_${terraform-version.selected}_darwin_arm64.zip";
            "sha" = "sha256-2gx+8nipETR4YnWOdXOlkHNl5mSFwmN89cIXxeInmS4=";
            "checksum" = "da0c7ef278a911347862758e7573a5907365e66485c2637cf5c217c5e227992e";
          };
          "x86_64-linux" = {
            "url" = "https://releases.hashicorp.com/terraform/${terraform-version.selected}/terraform_${terraform-version.selected}_linux_amd64.zip";
            "sha" = "sha256-5vFrLwsTfuVynKqMTnmjuuTuJhrNGYofz6hYSmKWYFs=";
            "checksum" = "e6f16b2f0b137ee5729caa8c4e79a3bae4ee261acd198a1fcfa8584a6296605b";
          };
          # linux container running on darwin or arm linux
          "aarch64-linux" = {
            "url" = "https://releases.hashicorp.com/terraform/${terraform-version.selected}/terraform_${terraform-version.selected}_linux_arm64.zip";
            "sha" = "sha256-hY4IwYGna2siPox2eo6YOSLuvi0GLblJot5mzgQMNow=";
            "checksum" = "858e08c181a76b6b223e8c767a8e983922eebe2d062db949a2de66ce040c368c";
          };
        };
        terraform = pkgs.stdenv.mkDerivation {
          name = "terraform-${terraform-version.selected}";
          src = pkgs.fetchurl {
            url = terraform-prep."${system}".url;
            sha256 = terraform-prep."${system}".sha;
          };
          checksum = terraform-prep."${system}".checksum;
          nativeBuildInputs = [ pkgs.unzip ];
          phases = [ "installPhase" ];
          installPhase = ''
            echo "$checksum  $src" | sha256sum -c -
            install -d $out/bin
            unzip -o $src -d $out/bin
            chmod +x $out/bin/terraform
          '';
        };

        gemini-cli = pkgs.gemini-cli-bin.overrideAttrs (oldAttrs: rec {
          version = "0.62.0";
          src = pkgs.fetchzip {
            url = "https://github.com/google-gemini/gemini-cli/releases/download/v${version}/gemini-cli-bundle.zip";
            hash = "sha256-OJx8+Lu/QPszslPzot3d3LgefU+XVR0uI7AWXIsLLhY=";
            stripRoot = false;
          };
        });

        macVscode = pkgs.writeShellScriptBin "code" ''
          exec /usr/local/bin/code "$@"
        '';

        swVers = pkgs.writeShellScriptBin "sw_vers" ''
          exec /usr/bin/sw_vers "$@"
        '';

        zshToBash = pkgs.writeShellScriptBin "zsh" ''
          exec bash "$@"
        '';

        initNodeEnv = pkgs.writeShellScriptBin "init-node-env" ''
          echo "Setting up Node environment..."
          if [ ! -f package.json ]; then
            npm init -y
          fi
          if ls eslint.config.* 1> /dev/null 2>&1; then
            echo "ESLint config already exists, skipping."
          else
            npm init @eslint/config@latest
          fi
        '';

        unfreePkgs = import nixpkgs {
          inherit system;
          config = {
            allowUnfree = true;
          };
        };

        claude-code = unfreePkgs.claude-code;
        github-copilot-cli = unfreePkgs.github-copilot-cli;
        antigravity-cli = unfreePkgs.antigravity-cli;

        ciPackages = [
          leftovers
          terraform
          github-copilot-cli
        ] ++ (with pkgs; [
          actionlint
          age
          awscli2
          bashInteractive
          cspell
          curl
          dig
          docker-client
          docker-compose
          eslint
          gh
          git
          gitleaks
          gnupg
          go
          golangci-lint
          google-cloud-sdk
          goreleaser
          gotestfmt
          gotestsum
          jq
          kubectl
          kubernetes-helm
          less
          markdownlint-cli
          nodejs_24
          openssh
          openssl
          prettier
          ripgrep
          ripgrep-all
          shellcheck
          shfmt
          tflint
          tfsec
          time
          tree
          trivy
          updatecli
          vim
          which
          xz
          yq-go
        ]);

        devPackages = ciPackages ++ [
          initNodeEnv
          gemini-cli
          antigravity-cli
          claude-code
        ] ++ (if pkgs.stdenv.hostPlatform.isDarwin then [
          macVscode
          swVers
          zshToBash
          pkgs.pinentry_mac
          pkgs.colima
          pkgs.age-plugin-se
        ] else []);

        ciShellPackage = pkgs.symlinkJoin {
          name = "ci-shell-package";
          paths = [
            (pkgs.buildEnv {
              name = "ci-shell-env";
              paths = ciPackages;
            })
          ];
        };

        devShellPackage = pkgs.symlinkJoin {
          name = "dev-shell-package";
          paths = [
            (pkgs.buildEnv {
              name = "dev-shell-env";
              paths = devPackages;
            })
          ];
        };
        in
        {
          packages.default = devShellPackage;
          packages.ci = ciShellPackage;

          devShells.default = pkgs.mkShell {
            buildInputs = [ devShellPackage ];
            shellHook = ''
            '';
          };

          devShells.ci = pkgs.mkShell {
            buildInputs = [ ciShellPackage ];
            shellHook = ''
            '';
          };
        }
      );
}
