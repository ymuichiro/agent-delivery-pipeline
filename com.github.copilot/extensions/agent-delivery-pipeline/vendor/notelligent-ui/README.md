# Notelligent UI source

These are the unmodified stylesheet, ECMAScript module and TypeScript declaration from [Notelligent UI 1.1.0](https://github.com/ymuichiro/notelligent-ui/tree/1.1.0/Web), commit `bc6574917ded762ba2972c5ffc0548f282183a02`. The loopback Canvas verifies the original sources and embeds the stylesheet and dependency-free module in the existing board HTML. No additional script request or build step is required. The host's semantic theme colors remain in use.

Verify the retained sources with `shasum -a 256 -c SHA256SUMS` on macOS or `sha256sum -c SHA256SUMS` on Linux in this directory. To update it, verify the intended upstream tag and commit, replace the original files, update the checksum and this reference, then run the board tests.

The upstream sources are identified separately from the application source. This copy does not assign an additional license to them.
