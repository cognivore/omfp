{
  description = "OMFP Whisper MLX + pyannote — local Apple Silicon MacBook speech-to-text & diarization";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      pkgs = import nixpkgs {
        system = "aarch64-darwin";
      };
    in
    {
      devShells.aarch64-darwin.default = pkgs.mkShell {
        packages = with pkgs; [
          python312
          python312Packages.virtualenv
          ffmpeg
          git
          pkg-config
        ];
        shellHook = ''
          export PYTHONNOUSERSITE=1
          echo "OMFP Whisper MLX shell (Apple Silicon): run ./install to set up .venv or reuse ~/whisper-mlx/.venv"
        '';
      };
    };
}
