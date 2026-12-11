import { dag, Container, Directory, argument, check, func, object } from "@dagger.io/dagger"

const NODE_IMAGE = "node:26-bookworm-slim"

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
}
