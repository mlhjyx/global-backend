export function workerIdentity(subject: string, instanceId: string): string {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(subject) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      instanceId,
    )
  )
    throw new Error("WORKER_IDENTITY_INVALID");
  return `${subject}:${instanceId}`;
}
