# Issue #81: evidence index (archive of 2026-12-18)

**Purpose:** to say where the #81 evidence is now, how to get it back, and how to check that it is unchanged. Written when the generated results and the Phase 81.1 spike were removed from the working tree of `feat/81-dicom-annotation-persistence` (repository hygiene of PR #120). Nothing was edited or regenerated: every archived file is byte-identical to the one that was in the tree.

This is not a clinical approval. The open gates stay open: #116, #117, the #80 physician review of the wording, and F25. Annotation persistence stays off by default; purge stays disabled.

## 1. Three kinds of material, kept in different ways

| Kind | Where | Durable? | What preserves it |
|---|---|---|---|
| **Archived evidence**: generated results, the spike, one superseded script (§2, §4) | Git tag `issue-81-evidence` on GitHub | Yes, as long as the tag is kept | The files themselves, in Git. The SHA-256 below verifies them. |
| **Locally retained builds**: the `dist/81.4b/` builds the owner accepted (§5) | This workstation only, in the ignored `dist/81.4b/` | **No** | Nothing in Git. The SHA-256 below **identifies** the builds; it does **not** preserve them. If the folder is deleted, the builds are gone and only a rebuild from source is possible, which has not been shown to be byte-identical. |
| **Reproducible source**: code, permanent tests, scripts and documents | The branch, and `main` after the merge | Yes | Git history. The application code of the accepted builds equals commit `d57ec4b` (REPORT-81.4c). |

A working copy of the archive is also in `tmp/issue-81/` on this workstation (ignored by Git, not durable). It is a convenience, not the preservation.

## 2. The archive

| | |
|---|---|
| Tag | `issue-81-evidence` (annotated) |
| Tag object | `0e803ad1061ac6bdba7ae6bfefe9ff0ad7e529d4` |
| Commit | `d199ec63fe36114fa40b2eef3c24da0ab93ab7ea` (Phase 81.4c record, the PR #120 head when the tag was made) |
| Verified on the remote | `git ls-remote origin refs/tags/issue-81-evidence^{}` gives the commit above |
| Files | 115, 3463401 bytes (3382.2 KiB) |
| Clinical-validation evidence | 47 files, 1248308 bytes (1219.1 KiB), marked **C** in §4 |

| Part | Files | Bytes |
|---|---|---|
| `results/` (generated evidence, 81.1 to 81.4b) | 90 | 3221957 |
| `spike/` (Phase 81.1 reference model) | 24 | 215061 |
| `verify-81.3b/run.mjs` (one-time 81.3b smoke, superseded) | 1 | 26383 |

**Content check before the tag was pushed (2026-12-18):** all 25 screenshots were inspected one by one, and every text file was searched for tokens, connection strings with passwords, private keys, e-mail addresses, home-folder paths and patient attributes. Found: synthetic projects, phantoms and notes only; no credentials, no tokens (the only token is the unsigned synthetic template `h.<payload>.s` in `verify-81.3b/run.mjs`), no personal information, no real clinical data. The logs do name the local disposable database, its role and port (`127.0.0.1:5432`), and the scripts name `auth.childbex.com`, which they map to a local container.

## 3. How to get it back and check it

```sh
git fetch origin tag issue-81-evidence
git rev-parse 'issue-81-evidence^{commit}'      # d199ec63fe36114fa40b2eef3c24da0ab93ab7ea
git show issue-81-evidence:docs/issue-81/results/81.4b/recovery.json
git worktree add ../childbex-issue-81-evidence issue-81-evidence   # a full checkout, e.g. to run the spike
```

To check one file: `git cat-file blob issue-81-evidence:<path> | sha256sum` and compare with §4. In the browser: `https://github.com/Rudchyk/childbex/blob/issue-81-evidence/<path>`.

Within the reports, links into `results/` and `spike/` point to the tag. Plain-text paths such as `results/81.2b/full-run/` mean the same path at the tag.

## 4. Archived files

**C** marks evidence to keep for clinical validation:
- all of 81.4b, the automated acceptance the owner then repeated by hand;
- all of 81.4a, with its failed runs (73 of 76; #80 8188 of 8192);
- the F25 loading baseline, `results/81.3b.1/benchmark/`;
- the proof of the pre-existing backend failures, `results/81.2d/main-baseline/`;
- every `guard.jsonl`, the proof that only the authorized disposable database was used.

| | Path (under `docs/issue-81/`) | Bytes | SHA-256 |
|---|---|---|---|
|  | [results/81.2b/annotation-run/console.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2b/annotation-run/console.txt) | 10117 | `a5dd7e20a11b6fe8676f8d364b4010872146ee2ac9267bbd78319546a067e956` |
| C | [results/81.2b/annotation-run/guard.jsonl](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2b/annotation-run/guard.jsonl) | 10100 | `9522aea849a0efed0b9f709a8e44d919b02e4d22bdeb20a1fd4feb45ff1c14cc` |
|  | [results/81.2b/annotation-run/summary.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2b/annotation-run/summary.json) | 911 | `a7040f922349063d28c187b0318ba5e9ab61a8a1ffb1552b8862cf6a89e1cc4a` |
|  | [results/81.2b/full-run/console.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2b/full-run/console.txt) | 8019 | `6dc45458587fdee78e79761c1300c1a6bf3ebeedb31a9fa9949c991f81af98d7` |
| C | [results/81.2b/full-run/guard.jsonl](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2b/full-run/guard.jsonl) | 14845 | `65f9dffff5e676de043bc8880b94566b426abd923172c10e4f895aa1bcaed280` |
|  | [results/81.2b/full-run/summary.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2b/full-run/summary.json) | 10016 | `c1f81e13bb33edf1c344a4b1cae39389ee45a3832f32912976130bb32583cf54` |
| C | [results/81.2b/timeouts-run/guard.jsonl](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2b/timeouts-run/guard.jsonl) | 193 | `db2f7c87eed3d8a8e73c7026810b73a3845ce3e61adf4ee247c7dfb0b91c69bc` |
|  | [results/81.2b/timeouts-run/summary.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2b/timeouts-run/summary.json) | 865 | `24476b5760a67caaffd77daf4cd6e40270e4b475d648a8f578cce874d24fc938` |
|  | [results/81.2c/annotation-run/console.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2c/annotation-run/console.txt) | 14976 | `4ffa0ad4799dc8a3b7deda62cec21bcb5133129c59d6c2c236add8abfd11095f` |
| C | [results/81.2c/annotation-run/guard.jsonl](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2c/annotation-run/guard.jsonl) | 14096 | `9a23b705d27b6bac422d460a582d68192c8961f67a36cf4bf5271f0bd917af17` |
|  | [results/81.2c/annotation-run/summary.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2c/annotation-run/summary.json) | 953 | `07023f692923e8a25c279cd925243c50a962418e3adf827e12cbf29adb40e258` |
|  | [results/81.2c/baseline-792160f-runner/console.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2c/baseline-792160f-runner/console.txt) | 8603 | `918a27afe488a0a11818c802fffad934fa321d4853d90c98864f3987843d63e0` |
| C | [results/81.2c/baseline-792160f-runner/guard.jsonl](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2c/baseline-792160f-runner/guard.jsonl) | 1442 | `6794a5d8abce3d97f995925d8c881b1755a1d02a4167303e5e7046e6fa1de1be` |
|  | [results/81.2c/baseline-792160f-runner/summary.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2c/baseline-792160f-runner/summary.json) | 909 | `b770574165c7e12c17737967ac474f2e174e031ac5b282916a6d53b329b406c4` |
|  | [results/81.2c/baseline-792160f/console.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2c/baseline-792160f/console.txt) | 23885 | `5b690ba2c86c6d4010b1379fbbe78305bdc449bb6e385c5b9ddffd729b44c0ec` |
| C | [results/81.2c/baseline-792160f/guard.jsonl](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2c/baseline-792160f/guard.jsonl) | 12098 | `0794f487a15ee22a299c15fc4f5f6f33b9f560d8a2520d4ae8ebda934a0cb4d6` |
|  | [results/81.2c/baseline-792160f/summary.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2c/baseline-792160f/summary.json) | 1094 | `5bb7f40743fdf14e196695c88f996812839bbd9cb99fc7aad7ceb7e3585626a8` |
|  | [results/81.2c/concurrent-runner-refused.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2c/concurrent-runner-refused.txt) | 161 | `d6981658aa4933ac04685ecc760e0ba6d5f56eeb22be801c930bee92df8f88f0` |
|  | [results/81.2c/full-run/console.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2c/full-run/console.txt) | 11769 | `6595ab2085b322257c492d43b624265ff8989905ae7c5215ac082a8e262758a1` |
| C | [results/81.2c/full-run/guard.jsonl](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2c/full-run/guard.jsonl) | 18841 | `7e94734870d6f4ad6417137c1f75223ec4329b845c5268999ea1d40913dea0ca` |
|  | [results/81.2c/full-run/summary.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2c/full-run/summary.json) | 10058 | `3def0d2ee76e59ffa0104e8bb253cd1d35b9fbc2a13e87b92088e6deaf972787` |
|  | [results/81.2d/annotation-run/console.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2d/annotation-run/console.txt) | 14965 | `cd0ffef74ae4e36dd2f7dbab0d14b932aba63d7c366a6c3022bd556dcb59a2cd` |
| C | [results/81.2d/annotation-run/guard.jsonl](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2d/annotation-run/guard.jsonl) | 14096 | `9a23b705d27b6bac422d460a582d68192c8961f67a36cf4bf5271f0bd917af17` |
|  | [results/81.2d/annotation-run/summary.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2d/annotation-run/summary.json) | 953 | `07023f692923e8a25c279cd925243c50a962418e3adf827e12cbf29adb40e258` |
|  | [results/81.2d/full-run/console.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2d/full-run/console.txt) | 34629 | `50e086a837cf83b2a026ac81ccc95bcff2e67ce35bbf0c07aa2641a541efb276` |
| C | [results/81.2d/full-run/guard.jsonl](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2d/full-run/guard.jsonl) | 57529 | `1d67b9d06bfde423e0e91b4bacfa33ae7c84df858a6baa9c53aa98b3c8399d27` |
|  | [results/81.2d/full-run/summary.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2d/full-run/summary.json) | 13209 | `3b667e9e35c6784f2445ff6e3fdcbc7289e348e6974ad4d7c3fa8f210d4c91ab` |
| C | [results/81.2d/main-baseline/console.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2d/main-baseline/console.txt) | 17616 | `4245921a16ec7d0092c011289310fc7aa101a7cc9a37f9909b1f36851b788510` |
| C | [results/81.2d/main-baseline/guard.jsonl](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2d/main-baseline/guard.jsonl) | 40548 | `474af6a5da7c42bc1d2efcc499fd8b08c3e5ddceb60c82c9857a684d1f9ab655` |
| C | [results/81.2d/main-baseline/summary.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.2d/main-baseline/summary.json) | 3526 | `5c5719dbc833dbbe10e7afe027de48474f1731347323cb9dd2d38c8f59478998` |
| C | [results/81.3b.1/benchmark/baseline-100.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/benchmark/baseline-100.json) | 2888 | `2b2dc4ebeaca1e3046cb0c45032f70bc4f9b01d8d3d97b02ab316857fc727185` |
| C | [results/81.3b.1/benchmark/persistence-disabled.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/benchmark/persistence-disabled.json) | 3204 | `e965b4014d1570e4272bd3042d6c0f9774341455a8272f9a99c0ced9d7173afa` |
| C | [results/81.3b.1/benchmark/persistence-enabled.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/benchmark/persistence-enabled.json) | 3621 | `e7c33f82ee0b99a96c4669c8850157f1fb9f5d1dcceccbda1d8426c7787e6330` |
|  | [results/81.3b.1/regression/issue-80.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/regression/issue-80.json) | 52642 | `fe70c75aebcdb152a5a38ef49bfc5f6d14db48a04d44300d4e234ca7f0770943` |
|  | [results/81.3b.1/regression/issue-82.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/regression/issue-82.json) | 19047 | `c0a452454bc28f97ef71ad0172843c9d23e56651d18d5b45819b21b1017d6058` |
|  | [results/81.3b.1/smoke/disabled.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/smoke/disabled.json) | 606 | `472c5e298aea3efa54cbb0fe6e9435477245e8a93e5a6f10a9ec57bab2185f7b` |
|  | [results/81.3b.1/smoke/enabled.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/smoke/enabled.json) | 3211 | `75decdd663916c1a9905f54efe041405c72071968d3eb2ec3a7aa9020d91cc1d` |
|  | [results/81.3b.1/smoke/located-drawn.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/smoke/located-drawn.png) | 126940 | `6993c7f84462309657d74aedb42075a852ca1c04cd64fb62403220bdc1dac9f7` |
|  | [results/81.3b.1/smoke/located-saved.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/smoke/located-saved.png) | 125987 | `d0797927a8d3575e3ec1ce6fea4bfbaecac7d5807f38676c84bc0d8c8b98f448` |
|  | [results/81.3b.1/smoke/no-secure-context.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/smoke/no-secure-context.png) | 129461 | `05fd54bc6858641fe2ab707f7efcb113032126cbf2f6fc264cbb4e325c408d02` |
|  | [results/81.3b.1/smoke/persistence-disabled.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b.1/smoke/persistence-disabled.png) | 111376 | `931af895444e3031991ecc63fb6b782bac54991d20b6193a451278131d6727ab` |
|  | [results/81.3b/01-drawn-and-saved.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b/01-drawn-and-saved.png) | 110475 | `885c5e9b287a7319a24a8920ed4d46f6a4293889b1fae509e0a04a192c217c6d` |
|  | [results/81.3b/02-note-dialog.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b/02-note-dialog.png) | 146929 | `21344a455cc58a0c00ee8c7c273fe662fdd3208bb9e74003b0ed223df349d4df` |
|  | [results/81.3b/03-restored.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b/03-restored.png) | 113456 | `0f67ac0d3969a2f66ac2addf7feed935e8696ff05312a5ea61a586b8eaab7925` |
|  | [results/81.3b/04-paused.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b/04-paused.png) | 123788 | `94d954578f358622945bbc6d3d516eb16680e3eeed82224932fec314401878d4` |
|  | [results/81.3b/05-leave-dialog.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b/05-leave-dialog.png) | 152703 | `77a7795d2969fc7bb4b78e8505c35309adce7859ef8844093ed5f229f7607531` |
|  | [results/81.3b/06-logout-dialog.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b/06-logout-dialog.png) | 153608 | `122061e4bc23173e93c05d80fcc3f5340ce8e861565d38df7ea09778067c0ddf` |
|  | [results/81.3b/07-conflict.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b/07-conflict.png) | 120944 | `05225dd06042a933d171fea78b36204f56a43f71a0e1d5a9a29f99f899dc624a` |
|  | [results/81.3b/08-resolved.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b/08-resolved.png) | 121318 | `0f6181ad3c296f9e5cb6634249f54273152f6ecd70e573f87d9ed373752228d7` |
|  | [results/81.3b/09-public-dwv.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b/09-public-dwv.png) | 47836 | `1071b2a45d33b1d112ad54903a46561eae9a3d241d998b224bf37598dbef6660` |
|  | [results/81.3b/results.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.3b/results.json) | 2665 | `9b6fc45191be6d351e7f35d47978b90fcfbae02f4e3fc379be2e412440899c65` |
| C | [results/81.4a/D1-disabled.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/D1-disabled.png) | 91262 | `34f9395b27dda1b628f733fa582df11c1719d4e0f8700267d4538f31f55a1610` |
| C | [results/81.4a/E11-reported.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/E11-reported.png) | 86451 | `1db854a945dd7ef550628e1628d1cfecd24ee6adeccbfcd05e268338fa6072aa` |
| C | [results/81.4a/E14-session-ended-unsaved.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/E14-session-ended-unsaved.png) | 36125 | `bc4d02275f037053dc8bf789bbe6bc0f8cf7a5a84c68ac702b5af9706c12f0ff` |
| C | [results/81.4a/E17-late-sign-in.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/E17-late-sign-in.png) | 9407 | `9130b923577533abe9756a342851ffa8464ae1d73e7f234cd36d742ab6eacc5d` |
| C | [results/81.4a/E6-conflict.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/E6-conflict.png) | 100766 | `11dae32c680fa6c9273ec3752f4ab416e041d0b184aba0e2802c4407e1f1cc0e` |
| C | [results/81.4a/E7-maintenance.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/E7-maintenance.png) | 99061 | `bd4cfefd7723860053260cc4f167325f798976863590eef8a2b374cca591f063` |
| C | [results/81.4a/disabled.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/disabled.json) | 6828 | `cc344330da5d9bd8fc657c2d8df7fcc7255449f9fd9779ce1b11007a29d7fe29` |
| C | [results/81.4a/e2e.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/e2e.json) | 13264 | `505cfb372517bd93c23b7b26fa8236731104d93ad7a521e091d98613a21a664a` |
| C | [results/81.4a/issue-80-headed-fullscreen.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/issue-80-headed-fullscreen.json) | 2443 | `c4c3699f856d8ef5dc87d7c3978f693fc9be020c961340abfff00726442c8943` |
| C | [results/81.4a/issue-80-headed.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/issue-80-headed.json) | 99549 | `c22ed7743a70458344b196752e0116a5f045c761f81706dd419af3c631b8afc8` |
| C | [results/81.4a/issue-82-headed.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/issue-82-headed.json) | 18963 | `96f2178c78aec3be1d673f145b14c83163c5bd617f5115953dd5ca117d7aa71f` |
| C | [results/81.4a/page-exceptions.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/page-exceptions.txt) | 188 | `f40288ae30fb1680271905890d6ffc851990780c254078d3b193874e078ee851` |
| C | [results/81.4a/postgres-annotation.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/postgres-annotation.json) | 1347 | `a57905ce305f94c752c98b333c8811d3e921cbd42cc923775a6786b524dab174` |
| C | [results/81.4a/postgres-snapshot.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4a/postgres-snapshot.json) | 974 | `908b7a1e8caf2712815ef4d571d4d0c8b6a6d45d311a263d3741769e85de47f4` |
| C | [results/81.4b/R1-before-81.4b.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/R1-before-81.4b.png) | 10712 | `6bc47f7dc582ac48a32c03a7a30ce71ad4f501bc92d611d6bc4c4f63577e5f9e` |
| C | [results/81.4b/R1-ended.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/R1-ended.png) | 28856 | `c975ed6e4aac849c1cda10261c37b6b1b460c2edb2632f81b0dcd761ac4b25ee` |
| C | [results/81.4b/R1-recovered.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/R1-recovered.png) | 95297 | `7dd365b35f6c7bac89ead991912241188dd14577e3a80da3540014ad2243714f` |
| C | [results/81.4b/R4-another-account.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/R4-another-account.png) | 32372 | `5fad245d6e06ee4d110f571737660ed9d23005d5b2c1d28a18bf4f04afe88b22` |
| C | [results/81.4b/R5-confirm.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/R5-confirm.png) | 51190 | `73e9615d4842a8ac3bdee2bc9513fc9a44d8f33285413e556d391742c8b56a96` |
| C | [results/81.4b/R9-read-only.png](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/R9-read-only.png) | 62245 | `6a7f7be390621d51c9f5655c74ef71cc0feec029a403259841281db9397ce258` |
| C | [results/81.4b/disabled-first-run.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/disabled-first-run.json) | 7106 | `a0482d6c6881f30b4efd32f129b0f736157fd99f79ef47ca1105411f3423eae2` |
| C | [results/81.4b/disabled.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/disabled.json) | 6833 | `bb454b88c79088295e84b9df3561b7c4f89e369e376780e8b24990406b39e6e3` |
| C | [results/81.4b/e2e.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/e2e.json) | 12351 | `39ae7637de0c82fc59b106e42618b077d42f9ecab4c41ea632d5f70f66a3b2fb` |
| C | [results/81.4b/issue-114.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/issue-114.json) | 8562 | `aa6dc82461ffbb0bfab503d2dcfe7cfff19573755f39e2e20520b6f8d37eba89` |
| C | [results/81.4b/issue-80-headed.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/issue-80-headed.json) | 99548 | `9df92782cdfaefcbc672761fcb06555694b2e3685d49b3b7870af6f24b7f1691` |
| C | [results/81.4b/issue-82-headed.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/issue-82-headed.json) | 18963 | `4f7aed65f46a264b45bd3a0ad0503bb360c35532b4d9bf1484dd4611dbbeca5c` |
| C | [results/81.4b/postgres-annotation.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/postgres-annotation.json) | 1347 | `a57905ce305f94c752c98b333c8811d3e921cbd42cc923775a6786b524dab174` |
| C | [results/81.4b/postgres-full.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/postgres-full.json) | 4286 | `5befa30a290469f5517d55532875b31c313f79f5637dfea5d5bf9c47ab0663bb` |
| C | [results/81.4b/recovery-before-81.4b.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/recovery-before-81.4b.json) | 2778 | `7dba3405880d760bbf9e9e8f01ab8886c698beeb9e32d9d438146f906b67edc8` |
| C | [results/81.4b/recovery-first-run.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/recovery-first-run.json) | 11218 | `4e0950f1e823effef13e138c563689054796afa53e6cfb372f605e6d8cc65f5c` |
| C | [results/81.4b/recovery.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/recovery.json) | 11101 | `2e88f0d48a3183f2a45f171458b6fa1d00ced811523e3cdb51a22a48dfd9559d` |
| C | [results/81.4b/unit-before-integration.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/81.4b/unit-before-integration.txt) | 2272 | `a27ffb9daff7361653ad29a5d75fc1f8e0bf1a84531eceabdcef6789e61533bb` |
|  | [results/SUMMARY.md](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/SUMMARY.md) | 12819 | `0e41fdc573e57efb6e094c201fbd707f3e44a825b0f3ee7d2f29d2dff3f61aa2` |
|  | [results/node-tests.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/node-tests.txt) | 7788 | `e2f360da3a980d356b0b03a788d06804bd222eed9348d3ddca8eadd381d1a479` |
|  | [results/regressions-baseline.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/regressions-baseline.txt) | 21152 | `6f0cfc0382c8234eb6d4c037090f0369d5f5f049cdf1bb2d3167573ef3ef5ee4` |
|  | [results/regressions-corrected.txt](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/regressions-corrected.txt) | 6108 | `dd3d491da96c6c155819f0c776b49b78bf6b8e6dfb018a4cc1a926d075b319d6` |
|  | [results/regressions.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/regressions.json) | 5125 | `b82f9df5c9c96c34bb848253d1ce53470111119b33fcedcc02f9c2a543e583ee` |
|  | [results/results-dpr1.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/results-dpr1.json) | 45782 | `4209e94a1763a1ce8c13a85607f5174c67e52bfd62acd06c4ec451aed6350716` |
|  | [results/results-dpr2.json](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/results/results-dpr2.json) | 45791 | `2d5844faba49eb240e5a55ff11c422e91c875d63349076831a22ce7a18e15c93` |
|  | [spike/README.md](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/README.md) | 4272 | `348269f271991c3f6b14e226859c7d74aef48aac846d182ba14003b2075c0c54` |
|  | [spike/harness.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/harness.mjs) | 4163 | `238068eaab5cee2b5b4cffa6461179709ecc279ffba49f3d711f4f1c834c6545` |
|  | [spike/lib/apiContract.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/lib/apiContract.mjs) | 3555 | `078fd54879b1dcb198cd06f96ccc766d75c003bcf6978a8c90ae077fb63c460c` |
|  | [spike/lib/codec.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/lib/codec.mjs) | 14130 | `36be270242acd36144c77852f1a19fa0e7dcdf525fb3795a3495b1747de20fcb` |
|  | [spike/lib/dwvBridge.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/lib/dwvBridge.mjs) | 10624 | `4e7ea0196817840ef5559c5bb24853787a17f0cf3c2f2b04736401243eb33142` |
|  | [spike/lib/hydration.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/lib/hydration.mjs) | 4008 | `c7413be401e59937b8d655ffa0a465384b07667a7730d8b8f258d4257b34c4a9` |
|  | [spike/lib/serverModel.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/lib/serverModel.mjs) | 17088 | `65c06f0464f7fc9a52ad1f096110aef038adfd8fe8fbd252805b15c21797137c` |
|  | [spike/lib/syncQueue.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/lib/syncQueue.mjs) | 12830 | `b75f9adf825627588bfde86eb46846ccbbb4758a6f788f9d179b2b491de211bc` |
|  | [spike/page/index.html](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/page/index.html) | 5794 | `cc3ee0fc5f7cdb1397fb04c47f59305dd3d09c904124ce70010cb132c4e21a2e` |
|  | [spike/page/shim-jszip.js](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/page/shim-jszip.js) | 29 | `3cf9828758c383e7059b7c506ffb164e08722a50b0a520e343044f08ce4a3489` |
|  | [spike/page/shim-konva.js](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/page/shim-konva.js) | 29 | `291261652bbf438e1af0f7c14541d64fc61ac8c474774338a77e982892744f7e` |
|  | [spike/page/shim-mw.js](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/page/shim-mw.js) | 33 | `e07205397ca03232e8c982f9bd30cf22b9f370cd8dfc659190c308c536f766a4` |
|  | [spike/page/spikeApi.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/page/spikeApi.mjs) | 10268 | `2ac58b173dafdbca1b91997273f017db22990d948fa79b8df1fcbc4c1acd5cdf` |
|  | [spike/probe81.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/probe81.mjs) | 4509 | `e8ee638cedaf01a15a1aefb1aebe94afd861aaee7048ed7329b4d85385c055a7` |
|  | [spike/regress.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/regress.mjs) | 4109 | `146147d3a5bd0a814fd01787beaeab1d1ddc3c4c597faa4ff2e982dcb7b01460` |
|  | [spike/spike81.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/spike81.mjs) | 52244 | `33bd08ef674f178576f86659bd1cc58b5770bfa6293ea0492fcad470def07949` |
|  | [spike/summarize.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/summarize.mjs) | 3882 | `5955aab91bf206a63531726b15b4a68fb019828f57010dcbf3b2b8a8df003375` |
|  | [spike/test/codec.test.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/test/codec.test.mjs) | 5730 | `890367ef0406b28d778e8d2917fd46e73f4c0969896f33e37b8b2d1a4380698c` |
|  | [spike/test/fakeDwv.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/test/fakeDwv.mjs) | 4211 | `a58eeeba2df32426acafab1b1f60043033f5e32ea958865cdc3a14bfcb87fc98` |
|  | [spike/test/fixtures.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/test/fixtures.mjs) | 2389 | `288f21631bbd49c9564bdca1402e78805edd9b67ddb82c87fae49b438a28294e` |
|  | [spike/test/hardening.test.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/test/hardening.test.mjs) | 7446 | `d512af3b36109720c72a4849bc6fcdbe345f215b74fd89fdbb42b21d563173c8` |
|  | [spike/test/regressions.test.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/test/regressions.test.mjs) | 21023 | `15db3e80278d6a57de64d08fc743f86195c0cec384bdd662f3d8726d542ff43f` |
|  | [spike/test/serverModel.test.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/test/serverModel.test.mjs) | 12802 | `93d7d3751ce99c673b785b62cc672228148c6d3ce748572a56f23eb2951f38e5` |
|  | [spike/test/syncQueue.test.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/spike/test/syncQueue.test.mjs) | 9893 | `e93a02442de813ad784356313e758aab967b89d566f67c2d04907074bb7e4f08` |
|  | [verify-81.3b/run.mjs](https://github.com/Rudchyk/childbex/blob/issue-81-evidence/docs/issue-81/verify-81.3b/run.mjs) | 26383 | `70cbc09d64dbf0f903b92dc220357a35aa4dab92bf4581e31f91f5bb35bd6803` |

## 5. Locally retained builds (not archived)

Built 2026-12-17 as in [ACCEPTANCE-81.4](ACCEPTANCE-81.4.md) §1; the owner acceptance of 2026-12-18 (REPORT-81.4c) used the first three. Hashed on 2026-12-18. For each build, the digest is the SHA-256 of its `sha256sum`-style list (`<sha256>  <path>\n` per file, paths relative to the build folder, sorted). The lists themselves are in `tmp/issue-81/builds-81.4b/` on this workstation only.

The newest file time in each build is before the acceptance date, which suggests no rebuild in between. File times are not proof.

| Build | Use | Files | Bytes | Newest file (UTC) | Digest (SHA-256) |
|---|---|---|---|---|---|
| `dist/81.4b/be` | Backend (owner acceptance 81.4c; automated 81.4b) | 265 | 1370799 | 2026-12-17 16:57:37 | `059f7dfc38f5c1bc19b1eb13d5f16cbb54a9f103bec60b7335bca6c3ee6a6ea7` |
| `dist/81.4b/gui-disabled` | GUI, persistence off (owner acceptance 81.4c; automated 81.4b) | 133 | 5752708 | 2026-12-17 17:00:53 | `a120c0e3e4796065e8d1a7f9260ea559f9da7d2f321776a248f79cf5188e1227` |
| `dist/81.4b/gui-enabled` | GUI, persistence enabled (owner acceptance 81.4c; automated 81.4b) | 133 | 5774002 | 2026-12-17 16:59:30 | `08630560891944ad09dcd77aaa0ee7e22f7f497b99b398b31d77be62faf0ec62` |
| `dist/81.4b/gui-baseline100` | Comparison only: the #100 GUI (`e596e3b`) | 129 | 5603561 | 2026-12-17 17:02:11 | `f2305dd610c69dc7e06424baaca1db99e9675610f7c3ef63e5097781a2a4695c` |
| `dist/81.4b/gui-before-81.4b` | Comparison only: the 81.4a GUI (R1–R3 "before") | 133 | 5759628 | 2026-12-17 17:06:36 | `101f4bac8a62ee6c1a706773d685c38aef0607511eb9962ba9491982677eff6f` |
| `dist/81.4b/gui-legacy` | Comparison only: GUI without the two `VITE_` variables (#114 matrix) | 133 | 5751348 | 2026-12-17 17:02:10 | `85ca4e443f80af3dd6f8b3bc309e13ac86653781b93d1e29732f4e93e01eab71` |

**What this does not do.** These digests let anyone holding a copy of a build prove that it is the accepted one. They cannot restore it. Keeping the builds themselves (for example as release assets) is a separate owner decision.

## 6. Scripts kept, and where they went

**Current status (OD-S10, 2027-01-01):** `bench.mjs` and `workstation.mjs`
were restored from `archive/101-pre-simplification-33bbd09`; their browser
dependencies remain present. The retired PostgreSQL E2E stack was not restored.
The `persistence.mjs` (E1–E17), `recovery.mjs` (R1–R9), and `disabled.mjs`
scenarios remain archived and must be ported into the current authorized test
environment before their applicable release gates. The F25 progressive-loading
gate remains open. No browser campaign ran during Milestone 1 remediation.

| Before | Now | Status |
|---|---|---|
| `docs/issue-81/verify-81.4b/recovery.mjs` | `archive/101-pre-simplification-33bbd09:scripts/issue81-e2e/recovery.mjs` | Archived; port R1–R9 before release gate |
| `docs/issue-81/verify-81.4a/run.mjs` | `archive/101-pre-simplification-33bbd09:scripts/issue81-e2e/persistence.mjs` | Archived; port E1–E17 before release gate |
| `docs/issue-81/verify-81.4a/disabled.mjs` | `archive/101-pre-simplification-33bbd09:scripts/issue81-e2e/disabled.mjs` | Archived; port persistence-off scenarios before release gate |
| `docs/issue-81/verify-81.4a/workstation.mjs` | [`scripts/issue81-e2e/workstation.mjs`](../../scripts/issue81-e2e/workstation.mjs) | Browser helper for the three above |
| `docs/issue-81/verify-81.3b.1/bench.mjs` | [`scripts/issue81-e2e/bench.mjs`](../../scripts/issue81-e2e/bench.mjs) | Loading benchmark, the F25 gate |
| `docs/issue-81/verify-81.3b/run.mjs` | archived (§4) | One-time 81.3b smoke, replaced by the above |

The 2026-12-18 relocation changed only import paths and usage comments. The
restored scripts use `docs/issue-80/verify/cdp.mjs`,
`docs/issue-80/verify/make-dicom.mjs`, and
`docs/issue-114/verify/browser.mjs`. The archived persistence, recovery, and
disabled scripts still depend on the retired `scripts/issue81-e2e-stack.js`;
that dependency must be replaced when their scenarios are ported.

## 7. Validation of the cleanup (2026-12-18)

The 81.4b recovery suite was run from its new path, `node scripts/issue81-e2e/recovery.mjs`, on the authorized disposable stack (`childbex_81_disposable`, role `childbex_81_tester`, local Keycloak 26.4), with the `dist/81.4b/gui-enabled` and `be` builds. Every attempt is listed.

| Run | Result | What happened |
|---|---|---|
| 1 | Infrastructure failure, 0/1 | Docker Desktop was not running. The stack stopped while preparing the local Keycloak TLS keystore, before any database connection. Docker Desktop was then started. |
| 2 | 55/56 | R1 timed out waiting for the Keycloak sign-in page on the first sign-in; R2–R9 passed. Docker had started seconds earlier and a heavy local `git` command was running at the same time. Machine load is the suspected cause, not a proven one. |
| 3 | **64/64 PASS** | Run on an otherwise idle machine. All database connections were `childbex_81_tester` on `childbex_81_disposable`; nothing was left behind. |

No timeout was increased and no assertion was changed or removed between the runs. The logs and result files are kept locally in `tmp/issue-81/` (ignored by Git, not durable).

The other moved scripts, `persistence.mjs`, `disabled.mjs` and `bench.mjs`, received static validation only: `node --check` and resolution of every relative import and its named exports. They were not run end to end after the move.
