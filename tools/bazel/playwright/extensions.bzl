"""The browser builds Playwright launches, by archive digest.

They are the revisions the installed `playwright-core` names in its `browsers.json`
(`scripts/toolchain-pins.test.ts`), laid out as `playwright install` lays them out: each archive
unpacked into the revision's directory, with the markers that say the install completed.

WebKit is built per operating-system release, so its archives are those of the releases this
repository runs on: macOS 26 and Ubuntu 26.04, the owner's machines and CI's runners. Playwright
serves Ubuntu 26.04 the Ubuntu 24.04 Firefox build.
"""

load("@bazel_tools//tools/build_defs/repo:http.bzl", "http_archive")

CHROMIUM_REVISION = "1259"

CHROMIUM_VERSION = "160.0.8195.19"

_CFT = "https://cdn.playwright.dev/builds/cft/%s/" % CHROMIUM_VERSION

_CHROMIUM = {
    "darwin_aarch64": (_CFT + "mac-arm64/chrome-mac-arm64.zip", "37691c711e0ed456563003c0cb073508ad9785b5f79b2485c0a83c0df98e0a0b"),
    "darwin_x64": (_CFT + "mac-x64/chrome-mac-x64.zip", "fe349285c12648019c698b4efb2241caee1cf2d4997704eb14bbcb6b56836310"),
    "linux_aarch64": (_CFT + "linux-arm64/chrome-linux-arm64.zip", "ec3473850f295bdb38f8452a9e98d2e0ec270f2344791545d8e3ad9228248b30"),
    "linux_x64": (_CFT + "linux64/chrome-linux64.zip", "ba295919382ff9695960754ef033405f1143183b7e2801aeafa73371850e7e88"),
}

_HEADLESS_SHELL = {
    "darwin_aarch64": (_CFT + "mac-arm64/chrome-headless-shell-mac-arm64.zip", "b3d3f679305164de15141ae6d47ee77684aeaf27df18385e0e511601e38ca3da"),
    "darwin_x64": (_CFT + "mac-x64/chrome-headless-shell-mac-x64.zip", "629f2a6151218b408261348f195c113d604ef6483b8f0d687b725c8f998b14fb"),
    "linux_aarch64": (_CFT + "linux-arm64/chrome-headless-shell-linux-arm64.zip", "ed459b696ed0f854e19facbd7f231b2282f1d707fe0c48d153e8ba4e872c846b"),
    "linux_x64": (_CFT + "linux64/chrome-headless-shell-linux64.zip", "0809928b7d89fff5fbb0f135afd93b950be8d4260631eda83f9ab7bda23e5e2b"),
}

WEBKIT_REVISION = "2405"

FIREFOX_REVISION = "1586"

_BUILDS = "https://cdn.playwright.dev/dbazure/download/playwright/builds/"

_WEBKIT = {
    "darwin_aarch64": (_BUILDS + "webkit/%s/webkit-mac-26-arm64.zip" % WEBKIT_REVISION, "47c13c36aac8a562a388ae52caadfcfa9974f4e868310c7fd364178caa6145cb"),
    "darwin_x64": (_BUILDS + "webkit/%s/webkit-mac-26.zip" % WEBKIT_REVISION, "88e845df6ce0551a265b1ab7324312a015234cde39fb253e84ba11c98fcc3cb3"),
    "linux_aarch64": (_BUILDS + "webkit/%s/webkit-ubuntu-26.04-arm64.zip" % WEBKIT_REVISION, "1ccf57c082f861efe164789320d802dd9bce8b3f997689e2826e54d210970257"),
    "linux_x64": (_BUILDS + "webkit/%s/webkit-ubuntu-26.04.zip" % WEBKIT_REVISION, "9ab766b89700546892aca23c6bfd44a702f32a0fd3bd6cc4003e37e0fdcd20de"),
}

_FIREFOX = {
    "darwin_aarch64": (_BUILDS + "firefox/%s/firefox-mac-arm64.zip" % FIREFOX_REVISION, "8fdd2cf6edf2ca57e8fdab139440ae58b35f94c589d5bbcfd6c5e640aef85d9c"),
    "darwin_x64": (_BUILDS + "firefox/%s/firefox-mac.zip" % FIREFOX_REVISION, "7049f9814861e21b10221b22f8b5140e219661938ff0624808d8936a70f85da8"),
    "linux_aarch64": (_BUILDS + "firefox/%s/firefox-ubuntu-24.04-arm64.zip" % FIREFOX_REVISION, "041469fd5fed736721a12e6cc813fa65296a5cae56e81d7205bce8008eb6a107"),
    "linux_x64": (_BUILDS + "firefox/%s/firefox-ubuntu-24.04.zip" % FIREFOX_REVISION, "3a677e1bbb2e1f600d2156baeb2e1fe03e5a61a086268f25db42349a6f4ca0c1"),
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
