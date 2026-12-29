# Shared by image-build.sh and image-tag.sh: names and content tags of the images.
REPO="${GITHUB_REPOSITORY:?set GITHUB_REPOSITORY, for example owner/audiostreamlogger}"
REGISTRY="ghcr.io/${REPO,,}"
SERVICES=(api worker recorder frontend)

image() { echo "$REGISTRY-$1"; }

# content_tag <service>: the same for every commit in which the files that go into
# this image are the same. The recorder image has no test files in it, so a change
# in only its tests must not give a new recorder image.
content_tag() {
    local hash
    hash=$(git ls-tree -r HEAD -- "Dockerfile.$1" .dockerignore "src/$1" \
        | { if [ "$1" = recorder ]; then grep -vE '\.test\.js$|/test-fixtures/'; else cat; fi; } \
        | sha256sum | cut -c1-16)
    echo "src-$hash"
}

# Is this image in the registry? Stops on any other error, such as a network
# failure: taking that for "no" would rebuild and so replace an unchanged image.
# A package that was never pushed can answer "denied".
exists() {
    local out
    if out=$(docker buildx imagetools inspect "$1" 2>&1); then return 0; fi
    if grep -qiE 'not found|unknown|denied|forbidden' <<<"$out"; then return 1; fi
    echo "Cannot tell whether $1 exists: $out" >&2
    exit 1
}
