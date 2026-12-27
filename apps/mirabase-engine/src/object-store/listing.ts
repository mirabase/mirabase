import { existsSync } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import { join, resolve } from "node:path"

import { ListObjectsV2Command, S3Client, type S3ClientConfig } from "@aws-sdk/client-s3"

import {
  OBJECT_STORE_LOCAL_DIR_ENV,
  objectStoreConfigProblem,
  objectStoreDriver,
  s3ConnectionConfigFromEnv,
  type ObjectStoreEnv,
} from "./factory.js"
import { validateS3Options, type S3ConnectionConfig } from "./s3-support.js"

export type StoredObject = { readonly key: string; readonly size: number; readonly lastModified: Date }

/** Every key the engine derives starts with it (`s3-support.ts`). */
const KEY_PREFIX = "t/"

/**
 * Lists every object under the engine's own prefix, page by page. For operator commands only: the engine never lists
 * its store, because the database is what says which objects exist. Reads names, sizes and dates, never content. In a
 * versioned bucket these are the current versions; what a delete left behind is not listed.
 */
export async function* listStoredObjects(env: ObjectStoreEnv = process.env): AsyncGenerator<readonly StoredObject[]> {
  const problem = objectStoreConfigProblem(env)
  if (problem !== undefined) throw new Error(problem)
  const s3 = s3ConnectionConfigFromEnv(env)
  if (s3 !== undefined) yield* listS3Objects(s3)
  else if (objectStoreDriver(env) === "local") yield* listLocalObjects(env[OBJECT_STORE_LOCAL_DIR_ENV]?.trim() ?? "")
}

export async function* listS3Objects(
  config: S3ConnectionConfig,
  deps: { readonly requestHandler?: S3ClientConfig["requestHandler"] } = {},
): AsyncGenerator<readonly StoredObject[]> {
  validateS3Options(config)
  const client = new S3Client({
    ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
    region: config.region,
    ...(config.accessKeyId === undefined || config.secretAccessKey === undefined
      ? {}
      : { credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey } }),
    forcePathStyle: config.forcePathStyle ?? config.endpoint !== undefined,
    requestHandler: deps.requestHandler ?? { requestTimeout: 30_000, connectionTimeout: 10_000 },
  })
  try {
    let token: string | undefined
    do {
      const page = await client.send(new ListObjectsV2Command({
        Bucket: config.bucket, Prefix: KEY_PREFIX, ...(token === undefined ? {} : { ContinuationToken: token }),
      }))
      const objects = (page.Contents ?? []).map((object) => {
        // A partial answer must stop the run: a missing date would hide how new an object is.
        if (object.Key === undefined || object.Size === undefined || object.LastModified === undefined) {
          throw new Error("the object store returned an incomplete listing")
        }
        return { key: object.Key, size: object.Size, lastModified: object.LastModified }
      })
      if (page.IsTruncated === true && page.NextContinuationToken === undefined) {
        throw new Error("the object store returned an incomplete listing")
      }
      if (objects.length > 0) yield objects
      token = page.IsTruncated === true ? page.NextContinuationToken : undefined
    } while (token !== undefined)
  } finally {
    client.destroy()
  }
}

/** The layout of `LocalObjectStore`: `objects/t/<tenant>/<kind>/<two digits>/<digest>`, with a `.meta` file beside it. */
async function* listLocalObjects(root: string): AsyncGenerator<readonly StoredObject[]> {
  const base = join(resolve(root), "objects")
  async function* walk(relative: string): AsyncGenerator<readonly StoredObject[]> {
    const objects: StoredObject[] = []
    for (const item of await readdir(join(base, relative), { withFileTypes: true })) {
      const key = `${relative}/${item.name}`
      if (item.isDirectory()) yield* walk(key)
      else if (!key.endsWith(".meta")) {
        const { size, mtime } = await stat(join(base, key))
        objects.push({ key, size, lastModified: mtime })
      }
    }
    if (objects.length > 0) yield objects
  }
  const top = KEY_PREFIX.slice(0, -1)
  // Made with the first object: a store without it is empty, as a bucket without the prefix is.
  if (existsSync(join(base, top))) yield* walk(top)
}
