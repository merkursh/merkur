"""The Emscripten release whisper-wasm compiles with, as the files the toolchain names.

A release archive holds the system libraries in every variant but LTO, which `@emsdk` would build
on each machine in a repository rule, after decoding 1 GB of xz and before the first action that
needs one. `scripts/emscripten-distribution.ts` cuts each release to what `@emsdk`'s template
names, builds the LTO libraries whisper-wasm links into its cache, and publishes the result,
98-110 MB of zstd, as the repository's `toolchain-emscripten-<version>` release, which this rule
fetches. `MODULE.bazel` puts these repositories in the place of `@emsdk`'s own.
"""

load("@emsdk//:emscripten_build_file.bzl", "EMSCRIPTEN_BUILD_FILE_CONTENT_TEMPLATE")

_RELEASE = "https://github.com/merkursh/merkur/releases/download/toolchain-emscripten-{version}/emscripten-{version}-{platform}.tar.zst"

def _emscripten_distribution_impl(rctx):
    rctx.download_and_extract(
        url = _RELEASE.format(version = rctx.attr.version, platform = rctx.attr.platform),
        sha256 = rctx.attr.sha256,
        type = "tar.zst",
    )
    rctx.file("BUILD.bazel", EMSCRIPTEN_BUILD_FILE_CONTENT_TEMPLATE.format(bin_extension = ""))
    return rctx.repo_metadata(reproducible = True)

emscripten_distribution = repository_rule(
    implementation = _emscripten_distribution_impl,
    attrs = {
        "platform": attr.string(mandatory = True, doc = "The archive's platform, `Linux-X64` in `emscripten-7.0.1-Linux-X64`."),
        "sha256": attr.string(mandatory = True, doc = "The archive's, which `scripts/emscripten-distribution.ts` prints."),
        "version": attr.string(mandatory = True, doc = "The `emsdk` module's."),
    },
)
