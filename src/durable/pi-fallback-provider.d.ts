/** The one function of @cad0p/pi-fallback-provider the bundle carries: its package ships TypeScript sources, no types. */
declare module "@cad0p/pi-fallback-provider/providers" {
  /**
   * Pi Roam's own provider ids and the names a person writes (`opencode-go-2`), for the Pi whose session worker runs in
   * `workerDir`. Only `names` are looked for, besides each provider's own. Throws when the Pi's store can't be read.
   */
  export function readProviderNaming(
    workerDir: string,
    names: readonly string[],
  ): { idOf(name: string): string | undefined; nameOf(id: string): string | undefined };
}
