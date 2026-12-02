import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectTrackedFolder } from "@t3tools/contracts/project";

import { useEnvironments } from "~/state/environments";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { getEnvironmentBrowsePlatform } from "../CommandPalette.logic";
import { AddTrackedFolderDialog } from "../settings/ProjectRepositoriesSettings";

export function ThreadRepositoryFolderDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectRoot: string;
  readonly busy: boolean;
  readonly onAdd: (folder: ProjectTrackedFolder) => Promise<void>;
  readonly onClose: () => void;
}) {
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === props.environmentId);
  const { canReadFiles } = useFilesystemReadAccess(props.environmentId);
  return (
    <AddTrackedFolderDialog
      purpose="attach"
      environmentId={props.environmentId}
      workspaceRoot={props.projectRoot}
      platform={getEnvironmentBrowsePlatform(environment?.serverConfig?.environment.platform.os)}
      canBrowse={canReadFiles}
      busy={props.busy}
      onAdd={props.onAdd}
      onClose={props.onClose}
    />
  );
}
