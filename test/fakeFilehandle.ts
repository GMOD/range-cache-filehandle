import type { ReadFileOptions, ReadFileTextOptions } from 'generic-filehandle2'

export function fakeReadFile(bytes = new Uint8Array(0)) {
  function readFile(options?: ReadFileOptions): Promise<Uint8Array<ArrayBuffer>>
  function readFile(options: ReadFileTextOptions): Promise<string>
  async function readFile(options?: ReadFileOptions | ReadFileTextOptions) {
    return typeof options === 'string' ||
      (options !== undefined && 'encoding' in options)
      ? new TextDecoder().decode(bytes)
      : bytes
  }
  return readFile
}
