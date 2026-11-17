"""The browser builds Playwright launches, by archive digest.

They are the revisions the installed `playwright-core` names in its `browsers.json`
(`scripts/toolchain-pins.test.ts`), laid out as `playwright install` lays them out: each archive
unpacked into the revision's directory, with the markers that say the install completed.

WebKit is built per operating-system release, so its archives are those of the releases this
repository runs on: macOS 26 and Ubuntu 26.04, the owner's machines and CI's runners. Playwright
serves Ubuntu 26.04 the Ubuntu 24.04 Firefox build.
"""

load("@bazel_tools//tools/build_defs/repo:http.bzl", "http_archive")

CHROMIUM_REVISION = "1254"

CHROMIUM_VERSION = "158.0.8127.18"

_CFT = "https://cdn.playwright.dev/builds/cft/%s/" % CHROMIUM_VERSION

_CHROMIUM = {
    "darwin_aarch64": (_CFT + "mac-arm64/chrome-mac-arm64.zip", "15d54783d40732983653ebc2171af38c6b5b5ab055a9afbf48d47c2b57836da9"),
    "darwin_x64": (_CFT + "mac-x64/chrome-mac-x64.zip", "8208cc4d3c9a06fb893e028180fac019eac7092814aaac8b0fd9a8d82fb1d168"),
    "linux_aarch64": (_CFT + "linux-arm64/chrome-linux-arm64.zip", "bca07f65a24f7cab8758c18f41b8561a40a2a1e98aa01f01e471399179bb6c61"),
    "linux_x64": (_CFT + "linux64/chrome-linux64.zip", "c6cb06e1574ac2f6c5c38e31551157fbcaa67e6366c89974084553c5a5772592"),
}

_HEADLESS_SHELL = {
    "darwin_aarch64": (_CFT + "mac-arm64/chrome-headless-shell-mac-arm64.zip", "f34261d2aad94fb71b336597acabf20166ee5a2f14926c731f33d04c5da6cd3f"),
    "darwin_x64": (_CFT + "mac-x64/chrome-headless-shell-mac-x64.zip", "81d6496c4e9b7c6a9f8d9cb18beef47d7da8eb235d1d5089f7385d19c1e378be"),
    "linux_aarch64": (_CFT + "linux-arm64/chrome-headless-shell-linux-arm64.zip", "b136462898353d94c7fab50f9cdaa6d8f0d4c190153916936aa0a03353a26bf2"),
    "linux_x64": (_CFT + "linux64/chrome-headless-shell-linux64.zip", "18352d22cb0cdf520cbff2ad8c41391f0e02a72886cb53b0fde4bdfc4bd075d6"),
}

WEBKIT_REVISION = "2388"

FIREFOX_REVISION = "1572"

_BUILDS = "https://cdn.playwright.dev/dbazure/download/playwright/builds/"

_WEBKIT = {
    "darwin_aarch64": (_BUILDS + "webkit/%s/webkit-mac-26-arm64.zip" % WEBKIT_REVISION, "d3cc730027105a014d0cbf53925bd7eababbdf8dbccbb4a3a1713c5f631dbcaf"),
    "darwin_x64": (_BUILDS + "webkit/%s/webkit-mac-26.zip" % WEBKIT_REVISION, "43603b6130fc1341e02b87dde0d635f02b6d2defb90bc4f4e4b4a2d101900872"),
    "linux_aarch64": (_BUILDS + "webkit/%s/webkit-ubuntu-26.04-arm64.zip" % WEBKIT_REVISION, "bbc73143b364fd40773c633cab3a233afe694f88b377ff2d925c6ae6abcedac8"),
    "linux_x64": (_BUILDS + "webkit/%s/webkit-ubuntu-26.04.zip" % WEBKIT_REVISION, "cb319df755931b7206411206e297105bf234939c3d7b9772c1156d993b8d0b1f"),
}

_FIREFOX = {
    "darwin_aarch64": (_BUILDS + "firefox/%s/firefox-mac-arm64.zip" % FIREFOX_REVISION, "9691b4a07405d8faf8a44f6378d66db480d36159d9e9c4ed1d6066687697e1f2"),
    "darwin_x64": (_BUILDS + "firefox/%s/firefox-mac.zip" % FIREFOX_REVISION, "f31ac41e6450c5c9040fc7290f3da8a6a5f5672b0075f18b37cbd28fbf95ad36"),
    "linux_aarch64": (_BUILDS + "firefox/%s/firefox-ubuntu-24.04-arm64.zip" % FIREFOX_REVISION, "0c60e94f3095eb5503dda490ab0ae5d338783a94511ed6fb410c2d7fdcbe29f9"),
    "linux_x64": (_BUILDS + "firefox/%s/firefox-ubuntu-24.04.zip" % FIREFOX_REVISION, "189ce3e09c61776010ab8a7cbffaa016b8b1914d3c9b50cb5ab6d0c5db4c368f"),
}

# The whole unpacked build; the install marker names the directory Playwright reads.
_BUILD = """filegroup(
    name = "browser",
    srcs = glob(["**"]),
    visibility = ["//visibility:public"],
)
"""

def _playwright_browsers_impl(module_ctx):
    for prefix, archives in [
        ("chromium_", _CHROMIUM),
        ("chromium_headless_shell_", _HEADLESS_SHELL),
        ("webkit_", _WEBKIT),
        ("firefox_", _FIREFOX),
    ]:
        for name, (url, digest) in archives.items():
            http_archive(
                name = prefix + name,
                build_file_content = _BUILD,
                patch_cmds = ["touch INSTALLATION_COMPLETE DEPENDENCIES_VALIDATED"],
                sha256 = digest,
                urls = [url],
            )
    return module_ctx.extension_metadata(reproducible = True)

playwright_browsers = module_extension(implementation = _playwright_browsers_impl)
