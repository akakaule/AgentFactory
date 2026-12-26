import { dag, Container, Directory, File, argument, check, func, object } from "@dagger.io/dagger"

const NODE_IMAGE = "node:26-bookworm-slim"

const REPO_URL = "https://github.com/akakaule/AgentFactory"

const SOURCE_IGNORE = [
  ".git",
  ".worktrees",
  ".claude/worktrees",
  ".dagger",
  ".npm-cache",
  "node_modules",
  "**/node_modules",
  "**/dist",
  "**/*.tsbuildinfo",
  "*.db",
  "*.db-shm",
  "*.db-wal",
  "db-backup",
  "logs",
  "e2e",
  "demo",
  "tmp-*",
  ".env*",
  "*.log",
]

/**
 * Hermetic Linux Node 26 CI pipeline for AgentFactory.
 *
 * Run locally by agents (via `task_git verify`) and as the CI fallback / main-branch
 * validation on GitHub Actions using `dagger --progress=plain call ci`.
 * `.dagger/` stays excluded from root `tsconfig.json`/`vitest.workspace.ts`, and `.dagger/.gitignore`
 * must keep `git status --porcelain` empty during runs so `cleanBefore && cleanAfter` holds.
 */
@object()
export class Agentfactory {
  /**
   * Linux Node 26 base container with git, cached npm ci dependencies, and the filtered repo source.
   */
  @func()
  base(
    @argument({ defaultPath: "/", ignore: SOURCE_IGNORE })
    source: Directory,
  ): Container {
    const manifests = dag
      .directory()
      .withDirectory(".", source, {
        include: ["package.json", "package-lock.json", "packages/*/package.json"],
      })

    return dag
      .container()
      .from(NODE_IMAGE)
      .withExec([
        "sh",
        "-c",
        "apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*",
      ])
      .withEnvVariable("CI", "true")
      .withWorkdir("/app")
      .withMountedCache("/root/.npm", dag.cacheVolume("agentfactory-npm-cache"))
      .withDirectory("/app", manifests)
      .withExec(["npm", "ci", "--no-audit", "--no-fund"])
      .withDirectory("/app", source, {
        exclude: ["node_modules", "**/node_modules"],
      })
  }

  /**
   * Compile all TypeScript workspace packages (`tsc -b`) and build the Vite web client.
   */
  @func()
  build(
    @argument({ defaultPath: "/", ignore: SOURCE_IGNORE })
    source: Directory,
  ): Container {
    return this.base(source).withExec(["npm", "run", "build"])
  }

  /**
   * Build the monorepo and run the full Vitest test suite inside the Linux container.
   */
  @func()
  async test(
    @argument({ defaultPath: "/", ignore: SOURCE_IGNORE })
    source: Directory,
  ): Promise<string> {
    return this.build(source).withExec(["npm", "test"]).stdout()
  }

  /**
   * Full CI entrypoint: build all packages + web client and run the complete test suite.
   */
  @func()
  async ci(
    @argument({ defaultPath: "/", ignore: SOURCE_IGNORE })
    source: Directory,
  ): Promise<string> {
    return this.test(source)
  }

  /**
   * Security scan of the filtered repo source: SAST (Opengrep), GitHub Actions audit (zizmor),
   * secrets (Gitleaks) and dependency vulnerabilities (Trivy). Returns the JSON evidence envelope.
   *
   * A failing scan is still a successful call: the verdict is the envelope's `passed` field, so a
   * caller that exports the file must check `passed == true` itself (`checkSecurity` does).
   */
  @func()
  security(
    @argument({ defaultPath: "/", ignore: SOURCE_IGNORE })
    source: Directory,
    /** Minimum severity that fails the scan: CRITICAL, HIGH, MEDIUM, LOW or NONE. */
    failOn: string = "HIGH",
    /** Commit the scanned tree was taken from, recorded in the evidence. */
    commitSha: string = "unknown",
    /** Branch the scanned tree was taken from, recorded in the evidence. */
    branch: string = "unknown",
    /** Repository URL recorded in the evidence. */
    repoUrl: string = REPO_URL,
  ): File {
    return dag.security().scanSource(source, {
      sastRulesets: "p/security-audit",
      failOn,
      commitSha,
      branch,
      repoUrl,
    })
  }

  /**
   * Dagger check entrypoint (`dagger check`) running the full CI pipeline.
   */
  @func()
  @check()
  async checkCi(
    @argument({ defaultPath: "/", ignore: SOURCE_IGNORE })
    source: Directory,
  ): Promise<void> {
    await this.test(source)
  }

  /**
   * Dagger check entrypoint (`dagger check`) that fails unless the security scan passes.
   */
  @func()
  @check()
  async checkSecurity(
    @argument({ defaultPath: "/", ignore: SOURCE_IGNORE })
    source: Directory,
  ): Promise<void> {
    const evidence = JSON.parse(await this.security(source).contents()) as {
      passed?: boolean
      outcome?: string
      failOnSeverity?: string
      findingsBySeverity?: Record<string, number>
      sources?: { tool?: string; concern?: string; passed?: boolean; outcome?: string }[]
    }
    if (evidence.passed === true) return

    const failed = (evidence.sources ?? [])
      .filter((s) => s.passed !== true)
      .map((s) => `${s.tool}/${s.concern}: ${s.outcome}`)
    throw new Error(
      `security scan did not pass (outcome ${evidence.outcome}, fail-on ${evidence.failOnSeverity}, ` +
        `findings ${JSON.stringify(evidence.findingsBySeverity ?? {})}, failed: ${failed.join(", ") || "unknown"})`,
    )
  }
}
