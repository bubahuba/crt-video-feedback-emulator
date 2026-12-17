/**
 * Re-register CLOUDFLARE_API_TOKEN as a Workers Builds build token and PATCH
 * production/preview build settings. Requires a user API token with
 * Workers Builds Configuration (Edit).
 */
const ACCOUNT_ID = '06657c7c1f257675fd7e26fe931c6f82'
const WORKER_NAME = 'crt-video-feedback-emulator'

/** User-owned token with Account → Workers Builds Configuration (Edit). */
const adminToken = process.env.CLOUDFLARE_BUILDS_ADMIN_TOKEN ?? process.env.CLOUDFLARE_API_TOKEN
/** Deploy token value (for registering as the build token secret). */
const deployToken = process.env.CLOUDFLARE_API_TOKEN

if (!adminToken) {
  console.error('Set CLOUDFLARE_BUILDS_ADMIN_TOKEN (or CLOUDFLARE_API_TOKEN) in secrets.')
  process.exit(1)
}
if (!deployToken) {
  console.error('CLOUDFLARE_API_TOKEN is not set')
  process.exit(1)
}

let activeToken = adminToken

async function cf(path, { method = 'GET', body, token = activeToken } = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json()
  if (!json.success) {
    const detail = JSON.stringify(json.errors ?? json, null, 2)
    throw new Error(`Cloudflare API ${method} ${path} failed: ${detail}`)
  }
  return json.result
}

try {
  await cf('/accounts/' + ACCOUNT_ID + '/builds/tokens')
} catch (e) {
  console.error(
    'Cannot access Workers Builds API. Use a user-owned API token with ' +
      'Account → Workers Builds Configuration (Edit), save it as GitHub secret ' +
      'CLOUDFLARE_BUILDS_ADMIN_TOKEN, and re-run this workflow. Or fix in dashboard: ' +
      'Worker → Settings → Builds → API token → Create new token → Save → Retry build.',
  )
  throw e
}

const verify = await cf('/user/tokens/verify', { token: deployToken })
console.log(`Deploy API token id=${verify.id} status=${verify.status}`)

const scripts = await cf(`/accounts/${ACCOUNT_ID}/workers/scripts`)
const worker = scripts.find((s) => s.id === WORKER_NAME)
if (!worker?.tag) {
  throw new Error(`Worker ${WORKER_NAME} not found in account`)
}
const scriptTag = worker.tag
console.log(`Worker tag=${scriptTag}`)

const buildTokenName = `workers-builds-${WORKER_NAME}-${new Date().toISOString().slice(0, 10)}`
let buildTokenUuid

const existing = await cf(`/accounts/${ACCOUNT_ID}/builds/tokens`)
const match = existing.find((t) => t.cloudflare_token_id === verify.id)
if (match?.build_token_uuid) {
  buildTokenUuid = match.build_token_uuid
  console.log(`Reusing existing build token ${match.build_token_name} (${buildTokenUuid})`)
} else {
  const created = await cf(`/accounts/${ACCOUNT_ID}/builds/tokens`, {
    method: 'POST',
    body: {
      build_token_name: buildTokenName,
      build_token_secret: deployToken,
      cloudflare_token_id: verify.id,
    },
  })
  buildTokenUuid = created.build_token_uuid
  console.log(`Created build token ${created.build_token_name} (${buildTokenUuid})`)
}

await cf(`/accounts/${ACCOUNT_ID}/builds/workers/${scriptTag}`, {
  method: 'PATCH',
  body: {
    production_settings: { build_token_uuid: buildTokenUuid },
    previews_base_config: { build_token_uuid: buildTokenUuid },
  },
})
console.log('Updated Workers Builds settings with new build_token_uuid')

const builds = await cf(`/accounts/${ACCOUNT_ID}/builds/workers/${scriptTag}/builds`)
const failed = builds.find((b) => b.build_outcome === 'failure' || b.status === 'failed')
if (failed?.build_uuid) {
  await cf(
    `/accounts/${ACCOUNT_ID}/builds/workers/${scriptTag}/builds/${failed.build_uuid}/retry`,
    { method: 'POST', body: {} },
  )
  console.log(`Retried failed build ${failed.build_uuid}`)
} else {
  const started = await cf(`/accounts/${ACCOUNT_ID}/builds/workers/${scriptTag}/builds`, {
    method: 'POST',
    body: { branch: 'main' },
  })
  console.log(`Started production build ${started.build_uuid}`)
}