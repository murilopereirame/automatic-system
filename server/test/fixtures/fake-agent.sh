#!/bin/sh
# Stand-in for a custom agent CLI with plain text output: reads the prompt from stdin.
prompt=$(cat)
echo "custom agent got: $prompt" >> custom-output.txt
echo "Working with model ${1:-default}"
echo "All done"
