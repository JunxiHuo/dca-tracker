/** True when PostgREST reports that the RPC, or this overload of it, is not deployed. */
export function isMissingRpc(error: { code?: string; message?: string; status?: number }): boolean {
  return error.code === 'PGRST202' || error.code === '404' || error.status === 404
    || /function .* does not exist|could not find .* function|Not Found/i.test(error.message ?? '');
}
