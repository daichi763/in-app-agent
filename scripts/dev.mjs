// npm run dev: ミモのサービス（8787）とシフトノートのモック（5173）を並べて起動する。
//   AGENT_MODE=live npm run dev   … service/.dev.vars の ANTHROPIC_API_KEY で AI につなぐ
import { spawn } from "node:child_process";
import fs from "node:fs";

const vars = "service/.dev.vars";
if (!fs.existsSync(vars)) {
  fs.copyFileSync("service/.dev.vars.example", vars);
  console.log(`${vars} を .dev.vars.example から作りました`);
}
// The demo app's learning account (built into the mock; no real person's data), so 使い方の学習 works out of the box.
if (!/^LEARN_LOGIN_SHIFTNOTE=/m.test(fs.readFileSync(vars, "utf8"))) {
  const text = fs.readFileSync(vars, "utf8");
  fs.appendFileSync(vars, `${text.endsWith("\n") || !text ? "" : "\n"}LEARN_LOGIN_SHIFTNOTE='{"id":"learner@example.com","password":"learn-pass"}'\n`);
  console.log(`${vars} にデモの学習用アカウント（LEARN_LOGIN_SHIFTNOTE）を足しました`);
}

const extra = process.env.AGENT_MODE ? ["--", "--var", `AGENT_MODE:${process.env.AGENT_MODE}`] : [];
const procs = [
  ["service", spawn("npm", ["--prefix", "service", "run", "dev", ...extra], { stdio: ["ignore", "pipe", "pipe"] })],
  ["mock", spawn("npm", ["--prefix", "apps/shiftnote-mock", "start"], { stdio: ["ignore", "pipe", "pipe"] })],
];
for (const [name, p] of procs) {
  const out = (d) => process.stdout.write(String(d).replace(/^(?=.)/gm, `[${name}] `));
  p.stdout.on("data", out);
  p.stderr.on("data", out);
  p.on("exit", (code) => {
    console.log(`[${name}] 終了しました（${code}）`);
    for (const [, q] of procs) q.kill();
    process.exit(code ?? 1);
  });
}
const stop = () => procs.forEach(([, p]) => p.kill());
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
