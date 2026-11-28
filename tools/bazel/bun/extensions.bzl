"""The Bun release `.bun-version` names, by archive digest (`bun run build:bun-archives`)."""

load("@bazel_tools//tools/build_defs/repo:http.bzl", "http_archive")

BUN_VERSION = "1.4.5"

_BUN = {
    "darwin_aarch64": ("darwin-aarch64", "b5d6bc2e13caf14e57c89661e89efd073ff16165b41bfe43882616410609cd10"),
    "darwin_x64": ("darwin-x64", "a4972e778cce4b6a194d7d289f326aa61576d71d80b7a53e9da2f3739566e5fd"),
    "linux_aarch64": ("linux-aarch64", "18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84"),
    # The baseline build, which needs no AVX2: `bun build --compile` embeds this runtime in
    # the released CLI, as the images do.
    "linux_x64": ("linux-x64-baseline", "dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463"),
}

def _bun_impl(module_ctx):
    for name, (platform, digest) in _BUN.items():
        http_archive(
            name = "bun_" + name,
            build_file_content = 'exports_files(["bun"], visibility = ["//visibility:public"])\n',
            sha256 = digest,
            strip_prefix = "bun-" + platform,
            urls = ["https://github.com/oven-sh/bun/releases/download/bun-v%s/bun-%s.zip" % (BUN_VERSION, platform)],
        )
    return module_ctx.extension_metadata(reproducible = True)

bun = module_extension(implementation = _bun_impl)
