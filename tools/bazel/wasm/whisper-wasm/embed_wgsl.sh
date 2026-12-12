#!/bin/sh
# ggml's WebGPU shaders as the C++ header its backend includes (`ggml-wgsl-shaders.hpp`): what
# ggml's CMake build generates with `wgsl-shaders/embed_wgsl.py`, without a Python toolchain.
# Every `.wgsl` file in the directory, sorted by name, becomes
# `const char* wgsl_<name> = R"wgsl(<source>)wgsl";`, its `#include "file"` lines replaced by
# that file's text, recursively.
#
#   embed_wgsl.sh <output header> <shader files...>
set -eu

output=$1
shift
directory=$(dirname "$1")

{
  printf '// Auto-generated shader embedding\n#include <string>\n\n'
  for shader in $(printf '%s\n' "$@" | grep '\.wgsl$' | LC_ALL=C sort); do
    name=$(basename "$shader" .wgsl)
    printf 'const char* wgsl_%s = R"wgsl(' "$name"
    awk -v directory="$directory" '
      function emit(path,    line, file) {
        while ((getline line < path) > 0) {
          if (line ~ /^[ \t]*#include[ \t]+"[^"]+"[ \t]*$/) {
            file = line
            sub(/^[ \t]*#include[ \t]+"/, "", file)
            sub(/"[ \t]*$/, "", file)
            emit(directory "/" file)
          } else {
            if (index(line, ")wgsl\"") > 0) {
              print "embed_wgsl.sh: " path " holds the raw string delimiter" > "/dev/stderr"
              exit 1
            }
            print line
          }
        }
        close(path)
      }
      BEGIN { emit(ARGV[1]); exit }
    ' "$shader"
    printf ')wgsl";\n\n'
  done
} > "$output"
