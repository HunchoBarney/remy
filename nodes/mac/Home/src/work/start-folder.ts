import type { Coder, Command, Project } from "./model"

export const startFolders = new WeakMap<Command, string | null>()

export function rememberFolder(command: Command, project?: Project, coder?: Coder) {
  if (startFolders.has(command)) return
  let folder: string | undefined
  if (project && coder?.offered) {
    for (const place of project.folders ?? []) {
      if (place.runner !== coder.id) continue
      const offer = coder.offered.find((one) => one.folder === place.folder)
      if (!offer) continue
      const repo = offer.repo ?? place.repo
      if (!project.repo || repo?.toLowerCase() === project.repo.toLowerCase()) {
        folder = offer.folder
        break
      }
      if (!repo) folder ??= offer.folder
    }
  }
  startFolders.set(command, folder ?? null)
}
