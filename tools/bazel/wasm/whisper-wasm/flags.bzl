"""How whisper.cpp and the shim compile and link for the voice worker: SIMD, pthreads and LTO."""

OPTIMIZATION = [
    "-O3",
    "-flto",
    "-msimd128",
    "-pthread",
]

# The Emscripten toolchain compiles every file with `-funsigned-char -fno-strict-aliasing`;
# whisper.cpp's own build uses the target's defaults, signed `char` and strict aliasing, and so
# does this one.
#
# With relaxed SIMD the linker would fuse `a * b + c` into an instruction that rounds as the
# processor likes. Contraction off, every build and every device gives the same transcript.
COPTS = OPTIMIZATION + [
    "-DNDEBUG",
    "-fsigned-char",
    "-fstrict-aliasing",
    "-ffp-contract=off",
]

# The toolchain also compiles C++ with `-fno-exceptions`, which rejects whisper.cpp's `try`. Its
# own build compiles them as Emscripten does by default, `-fignore-exceptions`: no handler is
# compiled and a throw aborts.
CXXOPTS = [
    "-std=gnu++17",
    "-fexceptions",
    "-fignore-exceptions",
]
