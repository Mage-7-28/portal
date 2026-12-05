# Third-Party Notices

Portal's own source code is released under the MIT License in [`LICENSE`](./LICENSE). The components listed here remain under their original licenses; this file does not relicense third-party code.

The versions below are the versions resolved by the current lockfiles. The frontend table lists direct dependencies, while the Rust table also calls out native bridge crates that can affect a packaged application. The complete transitive dependency graph remains pinned in `pnpm-lock.yaml` and `src-tauri/Cargo.lock`. `license-report.csv` is the machine-readable inventory with a scope column. When dependencies change, regenerate both records before publishing a new application bundle.

## Frontend runtime dependencies

| Component | Version | License | Source |
| --- | --- | --- | --- |
| `@codemirror/commands` | 6.11.2 | MIT | [@codemirror/commands](https://code.haverbeke.berlin/codemirror/commands) |
| `@codemirror/lang-css` | 6.3.1 | MIT | [@codemirror/lang-css](https://github.com/codemirror/lang-css) |
| `@codemirror/lang-html` | 6.4.12 | MIT | [@codemirror/lang-html](https://code.haverbeke.berlin/codemirror/lang-html) |
| `@codemirror/lang-javascript` | 6.2.5 | MIT | [@codemirror/lang-javascript](https://github.com/codemirror/lang-javascript) |
| `@codemirror/lang-json` | 6.0.2 | MIT | [@codemirror/lang-json](https://github.com/codemirror/lang-json) |
| `@codemirror/lang-python` | 6.2.1 | MIT | [@codemirror/lang-python](https://github.com/codemirror/lang-python) |
| `@codemirror/language` | 6.13.1 | MIT | [@codemirror/language](https://code.haverbeke.berlin/codemirror/language) |
| `@codemirror/search` | 6.7.3 | MIT | [@codemirror/search](https://code.haverbeke.berlin/codemirror/search) |
| `@codemirror/state` | 6.7.6 | MIT | [@codemirror/state](https://code.haverbeke.berlin/codemirror/state) |
| `@codemirror/theme-one-dark` | 6.1.3 | MIT | [@codemirror/theme-one-dark](https://github.com/codemirror/theme-one-dark) |
| `@codemirror/view` | 6.44.2 | MIT | [@codemirror/view](https://code.haverbeke.berlin/codemirror/view) |
| `@rc-component/virtual-list` | 1.0.2 | MIT | [react-component/virtual-list](https://github.com/react-component/virtual-list) |
| `@tauri-apps/api` | 2.10.1 | Apache-2.0 OR MIT | [tauri-apps/tauri](https://github.com/tauri-apps/tauri) |
| `@tauri-apps/plugin-clipboard-manager` | 2.3.2 | MIT OR Apache-2.0 | [tauri-apps/plugins-workspace](https://github.com/tauri-apps/plugins-workspace) |
| `@tauri-apps/plugin-dialog` | 2.6.0 | MIT OR Apache-2.0 | [tauri-apps/plugins-workspace](https://github.com/tauri-apps/plugins-workspace) |
| `@tauri-apps/plugin-global-shortcut` | 2.3.2 | MIT OR Apache-2.0 | [tauri-apps/plugins-workspace](https://github.com/tauri-apps/plugins-workspace) |
| `@tauri-apps/plugin-notification` | 2.3.3 | MIT OR Apache-2.0 | [tauri-apps/plugins-workspace](https://github.com/tauri-apps/plugins-workspace) |
| `@tauri-apps/plugin-opener` | 2.5.4 | MIT OR Apache-2.0 | [tauri-apps/plugins-workspace](https://github.com/tauri-apps/plugins-workspace) |
| `@tauri-apps/plugin-store` | 2.4.4 | MIT OR Apache-2.0 | [tauri-apps/plugins-workspace](https://github.com/tauri-apps/plugins-workspace) |
| `@xterm/addon-fit` | 0.11.0 | MIT | [xtermjs/xterm.js/tree/master/addons/addon-fit](https://github.com/xtermjs/xterm.js/tree/master/addons/addon-fit) |
| `@xterm/addon-search` | 0.16.0 | MIT | [xtermjs/xterm.js/tree/master/addons/addon-search](https://github.com/xtermjs/xterm.js/tree/master/addons/addon-search) |
| `@xterm/xterm` | 6.0.0 | MIT | [xtermjs/xterm.js](https://github.com/xtermjs/xterm.js) |
| `antd` | 6.3.3 | MIT | [ant-design/ant-design](https://github.com/ant-design/ant-design) |
| `prismjs` | 1.30.0 | MIT | [PrismJS/prism](https://github.com/PrismJS/prism) |
| `pubsub-js` | 1.9.5 | MIT | [mroderick/PubSubJS](https://github.com/mroderick/PubSubJS) |
| `react` | 19.2.4 | MIT | [facebook/react](https://github.com/facebook/react) |
| `react-dom` | 19.2.4 | MIT | [facebook/react](https://github.com/facebook/react) |
| `react-hot-toast` | 2.6.0 | MIT | [timolins/react-hot-toast](https://github.com/timolins/react-hot-toast) |
| `valtio` | 2.3.1 | MIT | [pmndrs/valtio](https://github.com/pmndrs/valtio) |

## CodeMirror and editor dependencies

The editor and its language parsers are loaded on demand. The following packages are distributed under the MIT License.

`@codemirror/autocomplete@6.20.4`, `@codemirror/commands@6.11.2`, `@codemirror/lang-css@6.3.1`, `@codemirror/lang-html@6.4.12`, `@codemirror/lang-javascript@6.2.5`, `@codemirror/lang-json@6.0.2`, `@codemirror/lang-python@6.2.1`, `@codemirror/language@6.13.1`, `@codemirror/lint@6.9.8`, `@codemirror/search@6.7.3`, `@codemirror/state@6.7.6`, `@codemirror/streamparser@6.0.0`, `@codemirror/theme-one-dark@6.1.3`, `@codemirror/view@6.44.2`

```text
MIT License

Copyright (C) 2018-2021 by Marijn Haverbeke <marijn@haverbeke.berlin> and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

`@lezer/common@1.5.7`, `@lezer/css@1.3.9`, `@lezer/highlight@1.2.5`, `@lezer/html@1.3.13`, `@lezer/javascript@1.5.7`, `@lezer/lr@1.4.13`

```text
MIT License

Copyright (C) 2018 by Marijn Haverbeke <marijn@haverbeke.berlin> and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

`@lezer/json@1.0.3`

```text
MIT License

Copyright (C) 2020 by Marijn Haverbeke <marijn@haverbeke.berlin>, Arun Srinivasan <rulfzid@gmail.com>, and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

`@lezer/python@1.1.20`

```text
MIT License

Copyright (C) 2020 by Marijn Haverbeke <marijn@haverbeke.berlin> and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

`crelt@1.0.7`

```text
Copyright (C) 2020 by Marijn Haverbeke <marijn@haverbeke.berlin>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

`style-mod@4.1.5`

```text
Copyright (C) 2018 by Marijn Haverbeke <marijn@haverbeke.berlin> and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

`w3c-keyname@2.2.8`

```text
Copyright (C) 2016 by Marijn Haverbeke <marijn@haverbeke.berlin> and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

`@marijn/find-cluster-break@1.0.4`

```text
MIT License

Copyright (C) 2024 by Marijn Haverbeke <marijn@haverbeke.berlin>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## Terminal color palette

The terminal themes Mocha, Macchiato, Frappé and Latte use the [Catppuccin palette](https://github.com/catppuccin/palette). Log keyword colors follow the selected terminal theme. The color values are embedded directly; no additional runtime dependency is required. Catppuccin is distributed under the following MIT License:

```text
MIT License

Copyright (c) 2021 Catppuccin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The IDEA dark theme matches the locally inspected IDEA `GitHub Dark Experimental` color scheme. Its ANSI colors use the dark palette from [GitHub Primer Primitives](https://github.com/primer/primitives) (`@primer/primitives` 7.10.0), with `scale.gray[0]` for bright white. The terminal background, caret and selection colors match the IDE settings. Only color values are embedded; no IDE plugin code or additional runtime dependency is included. Primer Primitives is distributed under the following MIT License:

```text
The MIT License (MIT)

Copyright (c) 2018 GitHub Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Rust dependencies and native bridges

| Component | Version | License | Source |
| --- | --- | --- | --- |
| `tauri` | 2.10.3 | Apache-2.0 OR MIT | [tauri-apps/tauri](https://github.com/tauri-apps/tauri) |
| `tauri-plugin-clipboard-manager` | 2.3.2 | Apache-2.0 OR MIT | [tauri-apps/plugins-workspace](https://github.com/tauri-apps/plugins-workspace) |
| `tauri-plugin-dialog` | 2.6.0 | Apache-2.0 OR MIT | [tauri-apps/plugins-workspace](https://github.com/tauri-apps/plugins-workspace) |
| `tauri-plugin-global-shortcut` | 2.3.2 | Apache-2.0 OR MIT | [tauri-apps/plugins-workspace](https://github.com/tauri-apps/plugins-workspace) |
| `tauri-plugin-notification` | 2.3.3 | Apache-2.0 OR MIT | [tauri-apps/plugins-workspace](https://github.com/tauri-apps/plugins-workspace) |
| `tauri-plugin-opener` | 2.5.4 | Apache-2.0 OR MIT | [tauri-apps/plugins-workspace](https://github.com/tauri-apps/plugins-workspace) |
| `tauri-plugin-store` | 2.4.4 | Apache-2.0 OR MIT | [tauri-apps/plugins-workspace](https://github.com/tauri-apps/plugins-workspace) |
| `serde` | 1.0.228 | MIT OR Apache-2.0 | [serde-rs/serde](https://github.com/serde-rs/serde) |
| `serde_json` | 1.0.149 | MIT OR Apache-2.0 | [serde-rs/json](https://github.com/serde-rs/json) |
| `dirs` | 5.0.1 | MIT OR Apache-2.0 | [soc/dirs-rs](https://github.com/soc/dirs-rs) |
| `ssh2` | 0.9.5 | MIT OR Apache-2.0 | [alexcrichton/ssh2-rs](https://github.com/alexcrichton/ssh2-rs) |
| `thiserror` | 1.0.69 | MIT OR Apache-2.0 | [dtolnay/thiserror](https://github.com/dtolnay/thiserror) |
| `tauri-build` | 2.5.6 | Apache-2.0 OR MIT | [tauri-apps/tauri](https://github.com/tauri-apps/tauri) |
| `windows-sys` | 0.52.0 | MIT OR Apache-2.0 | [microsoft/windows-rs](https://github.com/microsoft/windows-rs) |
| `aes-gcm` | 0.10.3 | Apache-2.0 OR MIT | [RustCrypto/AEADs](https://github.com/RustCrypto/AEADs) |
| `sha2` | 0.10.9 | MIT OR Apache-2.0 | [RustCrypto/hashes](https://github.com/RustCrypto/hashes) |
| `base64` | 0.22.1 | MIT OR Apache-2.0 | [marshallpierce/rust-base64](https://github.com/marshallpierce/rust-base64) |
| `rand` | 0.8.5 | MIT OR Apache-2.0 | [rust-random/rand](https://github.com/rust-random/rand) |
| `cap-std` | 4.0.3 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT | [bytecodealliance/cap-std](https://github.com/bytecodealliance/cap-std) |
| `cap-fs-ext` | 4.0.3 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT | [bytecodealliance/cap-std](https://github.com/bytecodealliance/cap-std) |
| `socket2` | 0.6.3 | MIT OR Apache-2.0 | [rust-lang/socket2](https://github.com/rust-lang/socket2) |
| `tar` | 0.4.46 | MIT OR Apache-2.0 | [composefs/tar-rs](https://github.com/composefs/tar-rs) |
| `flate2` | 1.1.9 | MIT OR Apache-2.0 | [rust-lang/flate2-rs](https://github.com/rust-lang/flate2-rs) |
| `tokio` | 1.50.0 | MIT | [tokio-rs/tokio](https://github.com/tokio-rs/tokio) |
| `libc` | 0.2.183 | MIT OR Apache-2.0 | [rust-lang/libc](https://github.com/rust-lang/libc) |
| `libssh2-sys` | 0.3.1 | MIT OR Apache-2.0 | [alexcrichton/ssh2-rs](https://github.com/alexcrichton/ssh2-rs) |
| `libz-sys` | 1.1.25 | MIT OR Apache-2.0 | [rust-lang/libz-sys](https://github.com/rust-lang/libz-sys) |
| `openssl-sys` | 0.9.112 | MIT | [rust-openssl/rust-openssl](https://github.com/rust-openssl/rust-openssl) |

## Transitive license exceptions

The current Rust lockfile also contains the following license families outside the project's own MIT license and the direct MIT/Apache-2.0 choices. They remain licenses of the upstream files and are not applied to Portal source code.

| Components | License | Reason / handling |
| --- | --- | --- |
| `cssparser`, `cssparser-macros`, `selectors`, `dtoa-short`, `option-ext` | [MPL-2.0](https://www.mozilla.org/en-US/MPL/2.0/) | Pulled in by Tauri/Wry, HTML/CSS and directory helpers. Keep the MPL notice; modified MPL files require corresponding source under MPL-2.0. |
| ICU4X crates (`icu_*`, `litemap`, `potential_utf`, `tinystr`, `writeable`, `yoke*`, `zerofrom*`, `zerotrie`, `zerovec*`) | [Unicode-3.0](https://www.unicode.org/license.txt) | Unicode data/code notice must remain available when those crates are shipped. |
| `r-efi` (target-conditional) | MIT OR Apache-2.0 OR LGPL-2.1-or-later | The expression provides MIT/Apache-2.0 alternatives; desktop builds do not select the EFI target. Recheck this row if EFI/WASI targets are added. |

## Copyright notices

`@xterm/xterm` includes the following copyright notices:

```text
Copyright (c) 2017-2019, The xterm.js authors
Copyright (c) 2014-2016, SourceLair Private Company
Copyright (c) 2012-2013, Christopher Jeffrey
```

`@xterm/addon-fit` includes:

```text
Copyright (c) 2019, The xterm.js authors
```

`@xterm/addon-search` includes:

```text
Copyright (c) 2017, The xterm.js authors (https://github.com/xtermjs/xterm.js)
```

The complete upstream license files remain authoritative; this inventory is not a replacement for every upstream license text. When distributing a bundled application, retain the license and notice files for the exact dependency versions used by that bundle.

## Compatibility notes

- MIT, BSD and ISC dependencies remain compatible with this project's MIT license, provided their copyright and license notices are retained.
- Dependencies offering `Apache-2.0 OR MIT` or `MIT OR Apache-2.0` are not relicensed by Portal. The selected license and any applicable Apache `NOTICE` text must remain available to recipients.
- MPL-2.0 dependencies use file-level copyleft: unmodified copies can remain separate dependencies, while changes to their files must retain the MPL terms. This does not require Portal's unrelated source files to become MPL-2.0.
- Unicode-3.0 is a separate upstream license for ICU data and related code; retain its notice when the corresponding crates are included.
- Development-only tools are listed in `license-report.csv` for source-repository transparency but are not part of the runtime application bundle.
- `ssh2` brings native `libssh2`, zlib and OpenSSL bindings. This project enables vendored OpenSSL; retain the bundled OpenSSL notices as well as the zlib/libssh2 notices for the exact target image; they are separate from the Rust binding licenses listed above.
- Linux packages may use system GTK, WebKitGTK and (depending on the Tauri plugin set) libappindicator libraries. macOS and Windows use system WebKit/WebView2 components. Their platform licenses are separate from the Rust and JavaScript package licenses and are not changed by Portal's MIT license.
- For a binary release, ship this notice file and the applicable upstream license/notice files alongside the installer or archive. Do not copy third-party text into `LICENSE`; keeping that file as the unmodified MIT template lets repository hosts identify the project license reliably.
