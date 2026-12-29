# Notelligent UI source

This is the unmodified stylesheet from [Notelligent UI 1.0.0](https://github.com/ymuichiro/notelligent-ui/tree/1.0.0/Web), commit `a35d4673d877dbb071a5ac4aeb6deaddf57a62db`. The loopback Canvas verifies and embeds the stylesheet in the board HTML. The host's semantic theme colors remain in use.

Verify the retained stylesheet with `shasum -a 256 -c SHA256SUMS` on macOS or `sha256sum -c SHA256SUMS` on Linux in this directory. To update it, verify the intended upstream tag and commit, replace the original stylesheet, update the checksum and this reference, then run the board tests.

The upstream stylesheet is identified separately from the application source. This copy does not assign an additional license to it.
