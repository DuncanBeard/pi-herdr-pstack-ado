# Third-party notices

## This package

`LICENSE` is the LICENSE of pi-herdr-pstack@1.1.0, unchanged. New files in this package are offered under the same MIT terms.

## Bundled pi-herdr-pstack

`node_modules/pi-herdr-pstack/` is pi-herdr-pstack@1.1.0 from npm, unchanged. It ships with its own `LICENSE`, `THIRD_PARTY_NOTICES.md` and `docs/provenance.md`, which record the sources, licenses and hashes of its skills. Its dependency `tla-ts` and that package's dependency `fflate` are bundled with their own `LICENSE` files.

## babysit-ado

`skills/babysit-ado/SKILL.md` is adapted from `skills/pstack/poteto-mode/playbooks/babysit.md` at pi-herdr-pstack@1.1.0, sha256 `f5cc5dcf9bc0ca2057a51dd56ea054fe158022736e49633a6de1be547d240ce3`. The adaptation replaces every `gh` read and write with its Azure DevOps equivalent through the az CLI. It keeps the playbook's modes, stop conditions, triage and authorization rules. `skills/babysit-ado/scripts/pr-state.mjs` is new.

pi-herdr-pstack adapted that playbook from [casualjim/pi-mimir](https://github.com/casualjim/pi-mimir) as the primary source, with [cursor/plugins](https://github.com/cursor/plugins) as context. Its `docs/provenance.md` records both. So `babysit-ado` carries pi-herdr-pstack's notice in `LICENSE` and these two:

```text
MIT License

Copyright (c) 2026 Lauren Tan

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

```text
MIT License

Copyright (c) 2026 Ivan Porto Carrero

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
