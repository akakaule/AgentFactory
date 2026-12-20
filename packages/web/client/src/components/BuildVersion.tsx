import { useBuildVersion, versionLabel } from '../useBuildVersion.js';

/**
 * The page foot: which build of AgentFactory the board runs. `0.3.0` is the build of release tag
 * v0.3.0; `0.3.0-2-gabc1234` is two commits after it, at commit abc1234. Renders nothing until the
 * board has answered. The foot is set in capitals, so the tooltip gives the version as git wrote it.
 */
export function BuildVersion() {
  const version = useBuildVersion();
  if (!version) return null;
  const name = `AgentFactory ${versionLabel(version)}`;
  return (
    <footer className="af-foot">
      <span className="af-version" title={`The board runs ${name}`}>{name}</span>
    </footer>
  );
}
