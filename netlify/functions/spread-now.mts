import { sampleSpreadsForUser } from '../lib/spread-sampler';
import { authenticate, createAdminClient, errMsg, getEnvironment, json } from '../lib/shared';

// HTTP function: POST /.netlify/functions/spread-now
// Takes one spread reading right now for the signed-in user, so you can check the sampler works without waiting for the
// schedule. (On a weekend the broker sends no quotes, so expect "no quotes received".)

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  try {
    const db = createAdminClient();
    const userId = await authenticate(req, db);
    if (!userId) return json({ error: 'unauthorized', message: 'Please sign in again.' }, 401);
    const out = await sampleSpreadsForUser(db, userId, getEnvironment(), Date.now() + 20_000);
    return json(out);
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', fn: 'spread-now', error: errMsg(err) }));
    return json({ error: 'server_error', message: errMsg(err) }, 500);
  }
}
