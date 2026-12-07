/**
 * Tests for @puddleworks/merge-preflight.
 *
 * Run with the "Test it" command in README.md.
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import { assertSpyCallArgs, stub } from "jsr:@std/testing@1.0.21/mock";
import {
  behaviour,
  type GlobalArgs,
  GlobalArgsSchema,
  model,
  type PreflightItem,
  ResultSchema,
  run,
  RunArgsSchema,
  tools,
} from "./merge_preflight.ts";

/** Values for the required inputs. */
const REQUIRED = { branch: "example", checkout: "example" };

/**
 * Placeholders that only need to pass the schema: these tests stub `run`.
 * Tests of the real behaviour call `run` with working settings of their own.
 */
const SETTINGS: GlobalArgs = { checkoutsRoot: "example" };

Deno.test("model type matches the app spec", () => {
  assertEquals(model.type, "@puddleworks/merge-preflight");
});

Deno.test("run arguments are exactly the specification inputs", () => {
  assertEquals(Object.keys(RunArgsSchema.shape).sort(), [
    "branch",
    "checkout",
    "target",
  ]);
});

Deno.test("run arguments apply the specification defaults", () => {
  assertEquals(RunArgsSchema.parse(REQUIRED), { ...REQUIRED, target: "main" });
});

Deno.test("run arguments require branch", () => {
  assertEquals(
    RunArgsSchema.safeParse({ ...REQUIRED, branch: undefined }).success,
    false,
  );
});

Deno.test("run arguments require checkout", () => {
  assertEquals(
    RunArgsSchema.safeParse({ ...REQUIRED, checkout: undefined }).success,
    false,
  );
});

Deno.test("run arguments reject values of the wrong type", () => {
  const wrong: Array<[string, unknown]> = [
    ["branch", 1],
    ["checkout", 1],
    ["target", 1],
  ];
  for (const [name, value] of wrong) {
    assertEquals(
      RunArgsSchema.safeParse({ ...REQUIRED, [name]: value }).success,
      false,
      name,
    );
  }
});

Deno.test("every setting must be set", () => {
  assertEquals(GlobalArgsSchema.safeParse({}).success, false);
  assertEquals(GlobalArgsSchema.safeParse(SETTINGS).success, true);
});

Deno.test("run writes one result resource with the arguments it ran with", async () => {
  using runStub = stub(behaviour, "run", () => Promise.resolve([]));
  const args = RunArgsSchema.parse(REQUIRED);
  const writes: Array<{ specName: string; data: Record<string, unknown> }> = [];
  const logs: Array<{ msg: string; props: Record<string, unknown> }> = [];
  const out = await model.methods.run.execute(args, {
    globalArgs: SETTINGS,
    logger: { info: (msg, props) => logs.push({ msg, props }) },
    writeResource: (specName, name, data) => {
      writes.push({ specName, data });
      return Promise.resolve({ name });
    },
  });
  assertEquals(logs, [
    {
      msg: "Preflight {branch} into {target} in {checkout}",
      props: { branch: "example", target: "main", checkout: "example" },
    },
    { msg: "Answered with {count} item(s)", props: { count: 0 } },
  ]);
  assertEquals(out.dataHandles.length, 1);
  assertSpyCallArgs(runStub, 0, [args, SETTINGS]);
  assertEquals(writes.length, 1);
  assertEquals(writes[0].specName, "result");
  assertEquals(writes[0].data.args, args);
  assertEquals(ResultSchema.safeParse(writes[0].data).success, true);
});

// ---------------------------------------------------------------------------
// The behaviour, against real git: a bare "origin" (standing in for GitHub),
// a second clone that pushes to it (another person), and the checkout under
// test, a clone under a temporary checkouts root. gh is always stubbed.
// ---------------------------------------------------------------------------

// The same git config everywhere: no user or system config, a fixed author.
for (
  const [k, v] of Object.entries({
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  })
) Deno.env.set(k, v);

async function sh(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<string> {
  const out = await new Deno.Command("git", {
    args,
    cwd,
    env: { LC_ALL: "C", ...env },
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) {
    throw new Error(
      `git ${args.join(" ")}: ${new TextDecoder().decode(out.stderr)}`,
    );
  }
  return new TextDecoder().decode(out.stdout).trim();
}

const LINES = "one\ntwo\nthree\nfour\nfive\n";

interface Fixture {
  root: string;
  checkouts: string;
  /** The clone that plays the other people pushing to GitHub. */
  other: string;
  /** The checkout under test, `work` under `checkouts`. */
  work: string;
  settings: GlobalArgs;
  /** The commit main and every branch start from. */
  seed: string;
  write(dir: string, file: string, text: string): Promise<void>;
  commit(dir: string, message: string): Promise<string>;
}

async function fixture(): Promise<Fixture> {
  const root = await Deno.realPath(await Deno.makeTempDir());
  const checkouts = `${root}/checkouts`;
  const other = `${root}/other`;
  const work = `${checkouts}/work`;
  await Deno.mkdir(checkouts);
  await sh(root, ["init", "-q", "--bare", "-b", "main", "origin.git"]);
  await sh(root, ["init", "-q", "-b", "main", "other"]);
  await sh(other, ["remote", "add", "origin", `${root}/origin.git`]);
  const write = (dir: string, file: string, text: string) =>
    Deno.writeTextFile(`${dir}/${file}`, text);
  const commit = async (dir: string, message: string) => {
    await sh(dir, ["add", "-A"]);
    await sh(dir, ["commit", "-q", "-m", message]);
    return await sh(dir, ["rev-parse", "HEAD"]);
  };
  await write(other, "shared.txt", LINES);
  await write(other, "big.txt", "big\n".repeat(40));
  const seed = await commit(other, "seed");
  await sh(other, ["push", "-q", "origin", "main"]);
  await sh(checkouts, ["clone", "-q", `${root}/origin.git`, "work"]);
  return {
    root,
    checkouts,
    other,
    work,
    settings: { checkoutsRoot: checkouts },
    seed,
    write,
    commit,
  };
}

/** feat: two commits (line one of shared.txt, a new file); main: one commit (line five). */
async function featAndMain(f: Fixture, featLine1 = "ONE", mainLine = 5) {
  await sh(f.other, ["checkout", "-q", "-b", "feat", f.seed]);
  await f.write(f.other, "shared.txt", LINES.replace("one", featLine1));
  await f.commit(f.other, "feat 1");
  await f.write(f.other, "feat.txt", "new\n");
  await f.commit(f.other, "feat 2");
  await sh(f.other, ["push", "-q", "origin", "feat"]);
  await sh(f.other, ["checkout", "-q", "main"]);
  const lines = LINES.split("\n");
  lines[mainLine - 1] = "MAIN";
  await f.write(f.other, "shared.txt", lines.join("\n"));
  await f.commit(f.other, "main 1");
  await sh(f.other, ["push", "-q", "origin", "main"]);
}

type GhReply = { code: number; stdout: string; stderr: string };
function ghReplies(reply: GhReply | Error) {
  return stub(
    tools,
    "gh",
    () =>
      reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply),
  );
}
const NO_PR: GhReply = { code: 0, stdout: "[]", stderr: "" };

async function one(
  f: Fixture,
  branch: string,
  extra: { checkout?: string; target?: string } = {},
): Promise<PreflightItem> {
  const items = await run(
    {
      branch,
      checkout: extra.checkout ?? "work",
      target: extra.target ?? "main",
    },
    f.settings,
  );
  assertEquals(items.length, 1);
  return items[0];
}

Deno.test("AC1: merge base, ahead and behind, files on both sides, no conflict", async () => {
  const f = await fixture();
  await featAndMain(f);
  using _gh = ghReplies(NO_PR);
  const item = await one(f, "feat");
  assertEquals(item.mergeBase, f.seed);
  assertEquals(item.ahead, 2);
  assertEquals(item.behind, 1);
  assertEquals(item.bothChanged, ["shared.txt"]);
  assertEquals(item.conflicts, false);
  assertEquals(item.conflictFiles, []);
  assertEquals(item.branchRef, "refs/remotes/origin/feat");
  assertEquals(item.targetRef, "refs/remotes/origin/main");
  assertMatch(item.text, /^feat into main in /);
  assertMatch(item.text, /2 commits ahead, 1 behind/);
  assertMatch(item.text, /Changed on both sides: shared\.txt/);
  assertMatch(item.text, /A merge would not conflict/);
});

Deno.test("AC1: the checkout by folder name and by path give the same answer", async () => {
  const f = await fixture();
  await featAndMain(f);
  using _gh = ghReplies(NO_PR);
  const byName = await one(f, "feat");
  const byPath = await one(f, "feat", { checkout: f.work });
  assertEquals({ ...byPath, text: "" }, { ...byName, text: "" });
});

Deno.test("AC1: the fetch uses origin's current heads", async () => {
  const f = await fixture();
  await featAndMain(f);
  using _gh = ghReplies(NO_PR);
  assertEquals((await one(f, "feat")).behind, 1);
  await f.write(f.other, "later.txt", "later\n");
  await f.commit(f.other, "main 2");
  await sh(f.other, ["push", "-q", "origin", "main"]);
  assertEquals((await one(f, "feat")).behind, 2);
});

Deno.test("AC1: a file renamed on one side and changed on the other counts as changed on both", async () => {
  const f = await fixture();
  await sh(f.other, ["checkout", "-q", "-b", "feat", f.seed]);
  await sh(f.other, ["mv", "big.txt", "moved.txt"]);
  await f.commit(f.other, "rename");
  await sh(f.other, ["push", "-q", "origin", "feat"]);
  await sh(f.other, ["checkout", "-q", "main"]);
  await f.write(f.other, "big.txt", "big\n".repeat(39) + "edited\n");
  await f.commit(f.other, "edit big");
  await sh(f.other, ["push", "-q", "origin", "main"]);
  using _gh = ghReplies(NO_PR);
  assertEquals((await one(f, "feat")).bothChanged, ["big.txt"]);
});

Deno.test("AC2: a merge that would conflict lists the conflicting files", async () => {
  const f = await fixture();
  await featAndMain(f, "FEAT", 1);
  using _gh = ghReplies(NO_PR);
  const item = await one(f, "feat");
  assertEquals(item.conflicts, true);
  assertEquals(item.conflictFiles, ["shared.txt"]);
  assertMatch(item.text, /A merge would conflict in: shared\.txt/);
});

Deno.test("AC3: a PR based on another branch is reported as stacked, naming its base", async () => {
  const f = await fixture();
  await featAndMain(f);
  using gh = ghReplies({
    code: 0,
    stdout: JSON.stringify([{
      number: 12,
      baseRefName: "draft/base",
      url: "https://github.com/o/r/pull/12",
    }]),
    stderr: "",
  });
  const item = await one(f, "feat");
  assertEquals(item.pullRequest.status, "stacked");
  assertEquals(item.pullRequest.base, "draft/base");
  assertEquals(item.pullRequest.number, 12);
  assertMatch(item.text, /PR #12 is stacked on draft\/base, not main/);
  assertEquals(gh.calls[0].args[0].slice(0, 4), [
    "pr",
    "list",
    "--head",
    "feat",
  ]);
  assertEquals(gh.calls[0].args[1], f.work);
});

Deno.test("AC3: a PR based on the target is reported as based on it", async () => {
  const f = await fixture();
  await featAndMain(f);
  using _gh = ghReplies({
    code: 0,
    stdout: JSON.stringify([{ number: 3, baseRefName: "main", url: "u" }]),
    stderr: "",
  });
  const item = await one(f, "feat");
  assertEquals(item.pullRequest.status, "based-on-target");
  assertMatch(item.text, /PR #3 is based on main/);
});

Deno.test("AC3: of two PRs, the one based on the target wins and the other is noted", async () => {
  const f = await fixture();
  await featAndMain(f);
  using _gh = ghReplies({
    code: 0,
    stdout: JSON.stringify([
      { number: 4, baseRefName: "draft/base", url: "u4" },
      { number: 5, baseRefName: "main", url: "u5" },
    ]),
    stderr: "",
  });
  const item = await one(f, "feat");
  assertEquals(item.pullRequest.status, "based-on-target");
  assertEquals(item.pullRequest.number, 5);
  assert(item.notes.some((n) => n.includes("#4") && n.includes("draft/base")));
});

Deno.test("AC3: no PR, and gh failing or missing, are each said", async () => {
  const f = await fixture();
  await featAndMain(f);
  {
    using _gh = ghReplies(NO_PR);
    const item = await one(f, "feat");
    assertEquals(item.pullRequest.status, "none");
    assertMatch(item.text, /No open PR/);
  }
  {
    using _gh = ghReplies({
      code: 4,
      stdout: "",
      stderr: "To get started with GitHub CLI, please run:  gh auth login\n",
    });
    const item = await one(f, "feat");
    assertEquals(item.pullRequest.status, "unavailable");
    assertMatch(item.text, /PR check unavailable: To get started/);
  }
  {
    using _gh = ghReplies(new Deno.errors.NotFound("gh"));
    const item = await one(f, "feat");
    assertEquals(item.pullRequest.status, "unavailable");
    assertMatch(item.pullRequest.reason ?? "", /gh is not installed/);
  }
});

Deno.test("AC4: a branch on neither side gives no answer", async () => {
  const f = await fixture();
  using _gh = ghReplies(NO_PR);
  assertEquals(
    await run(
      { branch: "nope/never", checkout: "work", target: "main" },
      f.settings,
    ),
    [],
  );
});

Deno.test("AC4: a branch only local, and one only on the remote, are both answered", async () => {
  const f = await fixture();
  await featAndMain(f);
  await sh(f.work, ["branch", "local-only"]);
  using _gh = ghReplies(NO_PR);
  assertEquals((await one(f, "local-only")).branchRef, "refs/heads/local-only");
  assertEquals((await one(f, "feat")).branchRef, "refs/remotes/origin/feat");
});

Deno.test("AC4: a branch deleted on origin is not answered from a stale remote-tracking ref", async () => {
  const f = await fixture();
  await featAndMain(f);
  await sh(f.work, ["fetch", "-q", "origin"]);
  await sh(f.other, ["push", "-q", "origin", "--delete", "feat"]);
  using _gh = ghReplies(NO_PR);
  assertEquals(
    await run({ branch: "feat", checkout: "work", target: "main" }, f.settings),
    [],
  );
});

Deno.test("a failed fetch answers from the last-fetched ref, or refuses; never 'No such branch'", async () => {
  const f = await fixture();
  await featAndMain(f);
  await sh(f.work, ["fetch", "-q", "origin"]);
  await sh(f.work, ["remote", "set-url", "origin", `${f.root}/missing.git`]);
  using _gh = ghReplies(NO_PR);
  const item = await one(f, "feat");
  assertEquals(item.branchRef, "refs/remotes/origin/feat");
  assertEquals(item.ahead, 2);
  assert(
    item.notes.some((n) => n.startsWith("Could not reach origin: ")),
  );
  await assertRejects(
    () =>
      run({ branch: "never", checkout: "work", target: "main" }, f.settings),
    Error,
    "Could not reach origin: ",
  );
});

Deno.test("a configured core.sshCommand is used for the fetch, not overridden", async () => {
  const f = await fixture();
  await featAndMain(f);
  await sh(f.work, ["fetch", "-q", "origin"]);
  const marker = `${f.root}/ssh-was-called`;
  const fakeSsh = `${f.root}/fake-ssh`;
  await Deno.writeTextFile(fakeSsh, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
  await Deno.chmod(fakeSsh, 0o755);
  await sh(f.work, ["config", "core.sshCommand", fakeSsh]);
  await sh(f.work, [
    "remote",
    "set-url",
    "origin",
    "ssh://git@example.invalid/o/r.git",
  ]);
  const saved = Deno.env.get("GIT_SSH_COMMAND");
  Deno.env.delete("GIT_SSH_COMMAND");
  try {
    using _gh = ghReplies(NO_PR);
    const item = await one(f, "feat");
    assertEquals(item.branchRef, "refs/remotes/origin/feat");
  } finally {
    if (saved !== undefined) Deno.env.set("GIT_SSH_COMMAND", saved);
  }
  assert(
    await Deno.stat(marker).then(() => true, () => false),
    "the fetch did not use core.sshCommand",
  );
});

/**
 * Runs `fn` with the environment variables set as given (`undefined` unsets
 * one), and puts back what was there before, whatever happens.
 */
async function withEnv<T>(
  vars: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved = Object.fromEntries(
    Object.keys(vars).map((k) => [k, Deno.env.get(k)]),
  );
  const apply = (from: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(from)) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  };
  apply(vars);
  try {
    return await fn();
  } finally {
    apply(saved);
  }
}

/**
 * A checkout whose origin is an ssh address that can't be reached, so the
 * fetch has to run ssh, and fails. Its remote-tracking refs are already
 * fetched, so `run` still answers from them.
 */
async function sshOrigin(): Promise<Fixture> {
  const f = await fixture();
  await featAndMain(f);
  await sh(f.work, ["fetch", "-q", "origin"]);
  await sh(f.work, [
    "remote",
    "set-url",
    "origin",
    "ssh://git@example.invalid/o/r.git",
  ]);
  return f;
}

/** Writes an executable shell script and returns its path. */
async function script(path: string, body: string): Promise<string> {
  await Deno.writeTextFile(path, `#!/bin/sh\n${body}\nexit 1\n`);
  await Deno.chmod(path, 0o755);
  return path;
}

const exists = (path: string) => Deno.stat(path).then(() => true, () => false);

for (const name of ["GIT_SSH_COMMAND", "GIT_SSH"]) {
  Deno.test(`${name} from the environment is used for the fetch, not overridden`, async () => {
    const f = await sshOrigin();
    const marker = `${f.root}/ssh-was-called`;
    const fakeSsh = await script(`${f.root}/fake-ssh`, `touch "${marker}"`);
    const other = name === "GIT_SSH" ? "GIT_SSH_COMMAND" : "GIT_SSH";
    await withEnv({ [name]: fakeSsh, [other]: undefined }, async () => {
      using _gh = ghReplies(NO_PR);
      const item = await one(f, "feat");
      assertEquals(item.branchRef, "refs/remotes/origin/feat");
    });
    assert(await exists(marker), `the fetch did not use ${name}`);
  });
}

Deno.test("with no ssh command set, the fetch runs ssh in batch mode", async () => {
  const f = await sshOrigin();
  const bin = `${f.root}/bin`;
  await Deno.mkdir(bin);
  const argsFile = `${f.root}/ssh-args`;
  await script(`${bin}/ssh`, `printf '%s\\n' "$@" > "${argsFile}"`);
  await withEnv(
    {
      GIT_SSH_COMMAND: undefined,
      GIT_SSH: undefined,
      PATH: `${bin}:${Deno.env.get("PATH")}`,
    },
    async () => {
      using _gh = ghReplies(NO_PR);
      const item = await one(f, "feat");
      assertEquals(item.branchRef, "refs/remotes/origin/feat");
    },
  );
  assert(await exists(argsFile), "the fetch did not run ssh");
  const args = (await Deno.readTextFile(argsFile)).split("\n");
  assert(
    args.some((a, i) => a === "-o" && args[i + 1] === "BatchMode=yes"),
    `ssh ran without -o BatchMode=yes: ${args.join(" ")}`,
  );
});

Deno.test("a local branch that differs from origin's is noted", async () => {
  const f = await fixture();
  await featAndMain(f);
  await sh(f.work, ["fetch", "-q", "origin"]);
  await sh(f.work, ["branch", "feat", "origin/feat~1"]);
  using _gh = ghReplies(NO_PR);
  const item = await one(f, "feat");
  assertEquals(item.branchRef, "refs/remotes/origin/feat");
  assert(
    item.notes.some((n) =>
      n.includes("Local feat is 0 ahead and 1 behind origin/feat")
    ),
  );
});

Deno.test("branches with no shared history: no merge base, no conflict check", async () => {
  const f = await fixture();
  await sh(f.other, ["checkout", "-q", "--orphan", "solo"]);
  await sh(f.other, ["rm", "-q", "-rf", "."]);
  await f.write(f.other, "solo.txt", "solo\n");
  await f.commit(f.other, "solo");
  await sh(f.other, ["push", "-q", "origin", "solo"]);
  using _gh = ghReplies(NO_PR);
  const item = await one(f, "solo");
  assertEquals(item.mergeBase, null);
  assertEquals(item.conflicts, null);
  assertEquals(item.bothChanged, []);
  assertMatch(item.text, /No merge base/);
});

Deno.test("a tag named like the branch doesn't change the answer", async () => {
  const f = await fixture();
  await featAndMain(f);
  await sh(f.work, ["tag", "feat", f.seed]);
  using _gh = ghReplies(NO_PR);
  const item = await one(f, "feat");
  assertEquals(item.ahead, 2);
  assertEquals(item.behind, 1);
});

Deno.test("AC5: branch heads, HEAD, the index and the working tree are unchanged", async () => {
  const f = await fixture();
  await featAndMain(f);
  await sh(f.work, ["branch", "keep", f.seed]);
  await f.write(f.work, "shared.txt", LINES + "staged\n");
  await sh(f.work, ["add", "shared.txt"]);
  await f.write(f.work, "shared.txt", LINES + "staged\nunstaged\n");
  await f.write(f.work, "untracked.txt", "u\n");
  const quiet = { GIT_OPTIONAL_LOCKS: "0" };
  const snapshot = async () => {
    // branch.ab is main's count against origin/main, which the fetch may move.
    const status = (await sh(
      f.work,
      ["status", "--porcelain=v2", "--branch"],
      quiet,
    )).split("\n").filter((l) => !l.startsWith("# branch.ab ")).join("\n");
    const head = await sh(f.work, ["symbolic-ref", "HEAD"], quiet);
    const heads = await sh(f.work, [
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      "refs/heads",
    ], quiet);
    const others = (await sh(
      f.work,
      [
        "for-each-ref",
        "--format=%(refname) %(if)%(symref)%(then)-> %(symref)%(else)%(objectname)%(end)",
      ],
      quiet,
    ))
      .split("\n")
      .filter((l) => !/^refs\/remotes\/origin\/(feat|main) /.test(l));
    const index = await Deno.readFile(`${f.work}/.git/index`);
    const tree = await Deno.readTextFile(`${f.work}/shared.txt`);
    return { status, head, heads, others, index: Array.from(index), tree };
  };
  const before = await snapshot();
  using _gh = ghReplies(NO_PR);
  await one(f, "feat");
  assertEquals(await snapshot(), before);
});

Deno.test("inputs that are not a branch or a checkout are refused", async () => {
  const f = await fixture();
  await Deno.mkdir(`${f.checkouts}/plain`);
  using _gh = ghReplies(NO_PR);
  const refuse = (branch: string, checkout: string, msg: string) =>
    assertRejects(
      () => run({ branch, checkout, target: "main" }, f.settings),
      Error,
      msg,
    );
  await refuse("-x", "work", "not a branch name");
  await refuse("@{-1}", "work", "not a branch name");
  await refuse("feat", "a/b", "a path must be absolute or start with ~");
  await refuse("feat", "..", "a path must be absolute or start with ~");
  await refuse("feat", "plain", "is not a git checkout");
  await refuse("feat", "absent", "is not a git checkout");
  await assertRejects(
    () =>
      run({ branch: "feat", checkout: "work", target: "-main" }, f.settings),
    Error,
    "not a branch name",
  );
});
