#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

if [[ $# -eq 1 && $1 == --all ]]; then
  if [[ ! -x node_modules/.bin/vp ]]; then
    pnpm install --frozen-lockfile
  fi
  exec ./scripts/deploy-desktop.ts
elif [[ $# -ne 0 ]]; then
  echo "Usage: ./build [--all]"
  echo "  No flags  Build a local DMG."
  echo "  --all     Build and publish a signed update to nix.internal from art or mob."
  if [[ $# -eq 1 && ( $1 == --help || $1 == -h ) ]]; then exit 0; fi
  exit 2
fi

print_artifact() {
  local green="" reset=""
  if [[ -t 1 ]]; then
    green=$'\033[32m'
    reset=$'\033[0m'
  fi
  printf '\n==> artifact: %s%s%s\n' "$green" "$PWD/$1" "$reset"
}

# nix-darwin's binutils puts GNU ar first on PATH, and Apple's ld rejects its
# archives ("invalid control bits") when linking the native resource monitor.
export AR=/usr/bin/ar

# An Apple team identity keeps Keychain access stable when an update changes the app's code hash.
sign_identity="${T3CODE_SIGN_IDENTITY-Apple Development}"
update_dir="${T3CODE_FORK_UPDATE_DIR:-}"
if [[ -n $update_dir && -z $sign_identity ]]; then
  echo "build.sh: desktop updates require a signing identity" >&2
  exit 1
fi
sign_keychain="$HOME/Library/Keychains/login.keychain-db"
sign_hash=""
if [[ -n $sign_identity ]]; then
  sign_hash="$(
    /usr/bin/security find-identity -v -p codesigning "$sign_keychain" \
      | awk -F'"' -v name="$sign_identity" '
          $2 ~ /^Apple Development: / {
            split($1, fields, " ")
            if (name == "Apple Development" || name == $2 || name == fields[2]) print fields[2]
          }'
  )"
  if [[ -z $sign_hash || $sign_hash == *$'\n'* ]]; then
    cat >&2 <<EOF
build.sh: expected one matching Apple Development identity in the login keychain.
Create one in Xcode → Settings → Accounts → Manage Certificates.
If you have several, set T3CODE_SIGN_IDENTITY to the full certificate name or fingerprint.
For an unsigned local DMG only, set T3CODE_SIGN_IDENTITY="".
EOF
    exit 1
  fi
fi

echo "==> installing dependencies"
if [[ -d node_modules ]]; then
  pnpm exec vp i
else
  # vp is installed into node_modules, so a fresh checkout bootstraps with pnpm.
  pnpm install --frozen-lockfile
fi

if [[ -n $update_dir ]]; then
  pnpm dist:desktop:artifact --platform mac --target dir --arch arm64 \
    --build-version "${T3CODE_DESKTOP_VERSION:?}" --output-dir "$update_dir"
else
  # Upstream rewrites package versions at release time and never commits the bump,
  # so the tree's package.json trails its own tag. Label the artifact from the
  # nearest stable tag instead; otherwise the updater reads the build as outdated
  # and offers to replace it with a stock release, discarding these patches.
  echo "==> fetching upstream tags"
  if ! git fetch --quiet --tags upstream; then
    echo "build.sh: could not fetch upstream tags, using local tags" >&2
  fi

  tag="$(git describe --tags --abbrev=0 --match 'v[0-9]*' --exclude '*nightly*' --exclude '*-preview*' HEAD 2>/dev/null || true)"
  if [[ -n $tag ]]; then
    echo "==> building with tag $tag"
  else
    echo "build.sh: no stable tag found, falling back to the package.json version" >&2
  fi
  version="${tag#v}"

  if [[ -z $sign_identity ]]; then
    if [[ -n $version ]]; then
      T3CODE_DESKTOP_VERSION="$version" pnpm dist:desktop:dmg
    else
      pnpm dist:desktop:dmg
    fi
    print_artifact "$(ls -t release/*.dmg | head -1)"
    exit 0
  fi

  rm -rf release/mac release/mac-arm64 release/mac-x64 release/mac-universal
  if [[ -n $version ]]; then
    T3CODE_DESKTOP_VERSION="$version" pnpm dist:desktop:artifact --platform mac --target dir
  else
    pnpm dist:desktop:artifact --platform mac --target dir
  fi
fi

shopt -s nullglob
apps=("${update_dir:-release}"/mac*/*.app)
if (( ${#apps[@]} != 1 )); then
  echo "build.sh: expected 1 built .app under ${update_dir:-release}/mac*, found ${#apps[@]}" >&2
  exit 1
fi
app_path="${apps[0]}"
if [[ -n $update_dir ]]; then
  # The feed from scripts/deploy-desktop.ts must be inside the app before signing.
  cp "$update_dir/app-update.yml" "$app_path/Contents/Resources/app-update.yml"
fi

# osx-sign's built-in identityValidation omits `-p codesigning`, so it misses
# certs trusted strictly for code signing. We already validated $sign_hash above.
echo "==> signing $app_path with Apple Development"
node --input-type=module -e '
  import sign from "./scripts/sign-macos.ts";
  await sign({
    app: process.argv[1],
    identity: process.argv[2],
    keychain: process.argv[3],
    identityValidation: false,
    platform: "darwin",
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    optionsForFile: () => ({ hardenedRuntime: false, timestamp: "none" }),
  });
' "$app_path" "$sign_hash" "$sign_keychain"

/usr/bin/codesign --verify --deep --strict "$app_path"
if [[ -n $update_dir ]]; then
  exit 0
fi

dmg_version="${version:-$(node -p 'require("./apps/server/package.json").version')}"
arch="$(uname -m)"
if [[ $arch == x86_64 ]]; then arch=x64; fi
dmg_path="release/T3-Code-${dmg_version}-${arch}.dmg"

dmg_tmp="$(mktemp -d)"
trap 'rm -rf "$dmg_tmp"' EXIT

ditto "$app_path" "$dmg_tmp/$(basename "$app_path")"
ln -s /Applications "$dmg_tmp/Applications"
hdiutil create -srcfolder "$dmg_tmp" -format ULFO -volname "T3 Code ${dmg_version}" -ov "$dmg_path"

print_artifact "$dmg_path"
