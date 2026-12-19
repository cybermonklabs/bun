# Oh My Pi's Bun fork

This repository builds the Bun that Oh My Pi ships. Branch `legion/INFRA-8096` is official Bun 1.4.5 (tag
`bun-v1.4.5`, commit `a7733435cf40429e3b35c36072769df2052b80f1`), then the CI commit that adds this directory and
`.github/workflows/omp-bun.yml`, then one commit per loader capability of the `bun:loader` module, each with its test.
GitHub Actions builds every push of that branch from source, tests the build against official Bun 1.4.5 on the same
runner, and publishes it as the release `omp-bun-1.4.5-<first 12 hex of the commit>`. Oh My Pi pins those releases'
archives by SHA-256. The fork cuts no other release.

The default branch is upstream's `main` as forked, with every upstream workflow disabled. The CI commit deletes every
other file under `.github/workflows/`, so a push of these branches starts `omp-bun.yml` and nothing else.

## Branches

`omp-bun.yml` runs on a push to these branches only; it has no tag trigger and no `workflow_dispatch`.

| Branch | Mode | `tree/`, the commit built | Builds | Publishes |
| --- | --- | --- | --- | --- |
| `legion/INFRA-8096` | member | the pushed commit | a release build per target | the release |
| `legion/INFRA-8096-ci-<n>` | stub | the pushed commit | configures only, then packs official Bun 1.4.5 | a draft, read back and deleted |
| `legion/INFRA-8096-upstream-ci-<n>` | upstream | the tip's parent | a release build per target | nothing |

An `upstream-ci` branch tests the capabilities ported onto upstream `main` (branch `legion/INFRA-8096-upstream`): its
tip is one commit on the port's head that adds this directory and the workflow and deletes every other workflow, and
the port's head is what gets built. Every job checks out the workflow's own commit as `tool/` (this directory only) and
the commit it builds as `tree/`, so a tree without `omp-ci/` builds and tests with these scripts and this list.

A stub run tries every job and step but the compile in minutes. Push a change to the workflow or these scripts to a
`legion/INFRA-8096-ci-<n>` branch first, and to `legion/INFRA-8096` once its stub run is green.

## Jobs

The job names are the check-run names GitHub shows.

- `mode` reads the branch name and says which mode the run is in and which commit is `tree/`.
- `build linux-x64` (`ubuntu-24.04`) and `build darwin-arm64` (`macos-15`) free disk, install the toolchain that
  `tree/` pins (`setup-toolchain.sh`), and build with `build.sh`:
  `GITHUB_SHA=<commit> node scripts/build.ts --profile=release --ci=on --os=<os> --arch=<arch> [--abi=gnu] --canary=off`.
  The variable is set in the shell so that `Bun.revision` is the built commit on any event. Where the job's cgroup v2
  CPU quota (`/sys/fs/cgroup/cpu.max`, rounded up to whole CPUs) is below `nproc`, the command also gets
  the `-j` ninja would choose on that many CPUs (2 for one, 3 for two, else the quota + 2, so a 4-CPU quota runs 6
  jobs as a 4-CPU runner does), which build.ts passes on to ninja; otherwise ninja runs its default. `build-info.txt`
  records which, with the quota and `nproc`, in both modes. The build first configures with `--configure-only`, which
  checks clang's and rustc's LLVM and the sysroot; it then downloads the prebuilt WebKit that `build.ninja` names,
  records its URL and SHA-256 (Bun's build does not check it), and hands that file to the build. The zips follow
  Bun's layout:
  `bun-<triplet>.zip` holds `bun-<triplet>/bun`, and on Linux the same binary is also `bun-linux-x64-baseline.zip`, as
  Bun's own release names its x64 build. In stub mode the build step is replaced by official Bun 1.4.5, checked by its
  SHA-256 and `Bun.revision`. The job's `timeout-minutes` is 360 and the build step's is 330, the hosted maximum, until
  the first measured build gives values to bind in `omp-bun.yml`.
- `test linux-x64` and `test darwin-arm64` compare the build with official Bun 1.4.5 (see below).
- `publish` runs on the member and stub branches after every build and test job succeeded. It uploads the zips,
  `SHASUMS256.txt` and a body that names the commit, the run, each SHA-256, each build's `bun --version` and
  `bun --revision`, the WebKit each build linked, and the build commands. It then reads the release back: the release
  must hold exactly those files, and GitHub's digest of each must be the file's SHA-256. A release of the same tag that
  another run made is left as it is and fails the job; an earlier attempt of the same run is completed. Only `publish`
  has `contents: write`; every other job reads.

The toolchain directory and ccache are kept in the Actions cache, saved only from runs of `legion/INFRA-8096`. A run
restores caches only from its own branch and the default branch, so a run of any other branch is cold.

## The test jobs

Each test job runs every entry of `own-tests.txt`, or of `candidate-tests.txt` until `own-tests.txt` exists, and
`js/bun/loader/` once `tree/test/js/bun/loader/` exists. An entry is a path relative to `test/`, matched as
`scripts/runner.node.ts` matches a positional filter: by substring, so a directory entry takes every test file under
it. `candidate-tests.txt` is the inventory of Bun's own tests that the member's changes touch. The candidates that pass
with official Bun 1.4.5 in the run of the CI commit become `own-tests.txt`, the frozen list: it is never empty, and a
later commit may add a line but never removes one.

The job removes `tree/test/parallel-allowlist.json`, so that no file runs in the runner's parallel batch, whose
failures count as passes when a solo rerun passes. It runs the list with official Bun 1.4.5 (the base side), then with
the build (the build side), on the same runner and checkout, each time as
`node scripts/runner.node.ts --exec-path <bun> --retries=0 --vendor=false --results-json <file> --junit --junit-temp-dir <name> <entries>`
with `CI` set. Each file's outcome comes from `--results-json`, and test names from the runner's JUnit files. Every
call's log must say `test/parallel-allowlist.json not loaded` and must show no batch phase, or the job fails. A list
that names `test/internal/parallel-allowlist.test.ts` gets a failure on both sides by design, because that test reads
the removed file.

The job passes when every listed file and test meets this rule (`compare.ts` applies it):

- A file under `js/bun/loader/` is a capability test. It fails on official Bun by design, so it is judged on the build
  alone and must pass there.
- Any other file must pass on the build wherever it passes on the base side.
- A file that passes on the base side and fails on the build side gets five fresh reruns on each side; the pair of runs
  that picked it does not count, and reruns are counted per side after it. It counts against the build, and fails the
  job, when a one-sided Fisher exact test of its build-side failures against its base-side failures gives p < 0.01;
  five build-side failures against none on the base side gives p = 1/252. When the build side failed more often without
  reaching that, it gets twenty more reruns on each side and is judged on all twenty-five the same way. After those, a
  test whose base side never failed and whose p is at least 0.01 and below 0.05 (5 or 6 of 25 against none) is
  borderline: it fails the job and is listed apart with its counts for the Bun member's reviewer, not as refused, so a
  later head's run judges it again. Otherwise it is listed as flaky with both counts.
- A file that fails on both sides gates nothing by itself. Its tests are compared by position, and a test that passes
  at the base and fails (or is missing) on the build is judged by the rerun rule above.
- A test's position is its describe path, then the line it was declared on, then its name with every run of digits
  masked. Tests of one describe path declared on one line whose masked names are equal (`test.each`, a loop, a name
  that holds a random port) are judged as one group: it passes when every member passes and fails when any fails.
- If the two sides' test lists for a file differ in length, in a masked name or in a group's size, or a rerun's list
  differs from that side's list, the file gives no result. That is a failed setup: it fails the job and is listed apart
  from refusals, never as a pass or as flaky. Capability tests are exempt, since official Bun cannot load them.
- A side's test list of a file is its first JUnit list: the first run's, or, when the runner wrote none for the file
  (as when its per-file timeout kills it), the first rerun's that has one. A file with no build-side list gets the five
  fresh reruns and is then refused if only the base side has a list, recorded as failing on both sides if neither ever
  has one, and otherwise judged as above, per file if it passes at the base; a file with no base-side list gives no
  result when a test fails in the build side's list, and is judged per file otherwise.
- A failing `beforeAll` or `afterAll` hook gives no result when it fails on the build side only. When it fails on both
  sides, the file is recorded as failing on both and decides nothing. A hook that fails on the base side alone leaves
  the file a base-side failure when the build passes, and gives no result when the build fails, since that failure has
  no base result to compare with.
- A file that fails on the base side alone is recorded and not rerun.
- A side that lacks an outcome for a file it was given fails the job, as does an entry that names no file the runner
  runs. A file that `test/expectations.txt` takes out of the run on that platform is recorded as skipped on both sides.

Before the comparison, a self-check step plants eighteen files, `p1-…` to `p18-…`, under
`tree/test/js/omp-ci-self-check/`, runs them through the same comparison, and removes them. They act only while
`OMP_CI_SELF_CHECK`, which only the self-check sets, names a directory, where a plant counts its runs on each side
(the run that picked it is run 1). The job fails unless each gets exactly its verdict and its reruns on each side:

| Plant | Planted | Verdict | Reruns per side |
| --- | --- | --- | --- |
| P1 | fails on every build-side run | refused, 5/5 against 0/5 | 5 |
| P2 | fails on the first build-side run only | flaky | 5 |
| P3 | fails on the first two build-side runs | flaky, 1/5 then 1/25 | 25 |
| P4 | fails on every odd build-side run | refused, 2/5 then 12/25 | 25 |
| P5 | fails on both sides, and one test fails on every build-side run | that test refused at its position, 5/5 | 5 |
| P6 | fails on build-side runs 1, 2, 8, 13, 18 and 23 | borderline, 5/25 against 0/25, p ≈ 0.025 | 25 |
| P7 | fails on both sides, writes no JUnit on its first build-side run, then has a test that passes at the base and fails on every build-side rerun | that test refused at its position, 5/5 | 5 |
| P8 | passes at the base, and writes no JUnit on any build-side run | refused, 5/5 | 5 |
| P9 | writes no JUnit on either side | failing on both sides, deciding nothing | 5 |
| P10 | is not a test file, so it gets no outcome | refused | 0 |
| P11 | names its test after the side it runs on | no result | 0 |
| P12 | registers an extra test on the build side only | no result | 0 |
| P13 | fails on both sides, and the middle one of three tests on one line fails on every build-side run | the group refused, 5/5 | 5 |
| P14 | has a `beforeAll` that fails on the build side only | no result | 0 |
| P15 | has a `beforeAll` that fails on the base side only, and a test that fails on the build side | no result | 0 |
| P16 | fails on both sides, and its one-line group has one more member on the build side | no result | 0 |
| P17 | writes no JUnit on the base side, and on the build side writes JUnit with one failing test | no result | 0 |
| P18 | as P7, but the build side's reruns register one extra test before the one that fails | no result | 1 |

### Attempts and the record

A test or `publish` job that fails for a cause outside the test outcomes (a lost runner, a failed download, a
cancelled job) may run again as a new attempt in the same run, which reuses the built zips. Every attempt keeps its
outcomes as the artifact `test-<platform>-attempt-<n>`: `self-check/` and `comparison/` hold each runner call's
`--results-json` file, JUnit directory and log, and `verdict.json` and `verdict.md` give each file's verdict and why.
A later attempt downloads the earlier attempts' artifacts, and every file or test that an earlier attempt refused stays
refused, so a later green attempt never replaces a refusal, and `publish` cannot run after one. To read the record of a
run, read every `test-<platform>-attempt-<n>/comparison/verdict.json` of it, not only the last.

## Measurements

Every job records its wall time, peak memory and free disk with `measure.sh`, under the workflow, job and check-run
names, the run id, the attempt and the head SHA. Each job's step summary shows the record. A build job keeps it in the
artifact `build-log-<platform>-attempt-<n>` with ninja's log, the build timings page, the memory samples, ccache's
statistics and `build-info.txt`. That step runs even when the build fails or runs out of time, so a build that does not
fit its runner still leaves its progress and measurements.

## Scripts

| File | What it does |
| --- | --- |
| `setup-toolchain.sh` | Installs the toolchain that `tree/` pins in `scripts/build/ci-images/spec.ts` and `rust-toolchain.toml`: Node.js, a host Bun, the pinned ninja, LLVM, cmake, Rust and, on Linux, the glibc 2.31 sysroot. Each download is checked by its SHA-256. |
| `build.sh` | Configures, records the WebKit tarball, builds (or packs official Bun 1.4.5 in stub mode), checks `Bun.revision` and writes the zips and `build-info.txt`. |
| `bun-rel.sh` | Fetches official Bun 1.4.5 for the host, checked by its pinned SHA-256 and `Bun.revision`. |
| `compare.ts` | The test jobs' comparison, reruns and self-check. |
| `publish.sh` | Makes, reads back and, for a stub run, deletes the release. |
| `measure.sh` | Records a job's wall time, peak memory and free disk. |
| `candidate-tests.txt` | The inventory of Bun's own tests that the member's changes touch. |

`setup-toolchain.sh` also runs outside Actions, for example as root in a plain `ubuntu:24.04` container with `git`,
`curl`, `ca-certificates`, `xz-utils`, `unzip` and `python3`: it installs what else it needs with apt, and writes the
PATH entries and variables a build needs to `$OMP_TOOLCHAIN/env.sh` (default `~/omp-toolchain/env.sh`). Source that
file before `node scripts/build.ts`.
