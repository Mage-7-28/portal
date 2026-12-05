const guards = new Set()
let prepared = false
export const registerDocumentGuard = guard => {
  guards.add(guard)
  return () => guards.delete(guard)
}
export const prepareDocuments = async () => {
  if (prepared) return true
  for (const guard of guards) {
    if (!(await guard.prepare())) {
      releaseDocuments()
      return false
    }
  }
  prepared = true
  return true
}
export const releaseDocuments = () => {
  prepared = false
  for (const guard of guards) guard.release()
}
