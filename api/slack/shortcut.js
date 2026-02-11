import { WebClient } from '@slack/web-api';
import OpenAI from 'openai';
import { LinearClient } from '@linear/sdk';
import { waitUntil } from '@vercel/functions';
import crypto from 'crypto';
import https from 'node:https';

const SLACK_TIMEOUT_MS = Number(process.env.SLACK_TIMEOUT_MS || 20000);
const SLACK_STEP_TIMEOUT_MS = Number(process.env.SLACK_STEP_TIMEOUT_MS || SLACK_TIMEOUT_MS + 2000);
const slackAgent = new https.Agent({ keepAlive: true, family: 4 });

const slack = new WebClient(process.env.SLACK_BOT_TOKEN, {
  retryConfig: { retries: 1 },
  timeout: SLACK_TIMEOUT_MS,
  agent: slackAgent
});
const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : null;
const linear = process.env.LINEAR_API_KEY
  ? new LinearClient({ apiKey: process.env.LINEAR_API_KEY })
  : null;

const LOG_LEVEL = process.env.LOG_LEVEL || 'info';
const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function log(level, message, meta = {}) {
  const minLevel = LOG_LEVELS[LOG_LEVEL] ?? LOG_LEVELS.info;
  if ((LOG_LEVELS[level] ?? LOG_LEVELS.info) < minLevel) {
    return;
  }

  const entry = {
    ts: new Date().toISOString(),
    level,
    message,
    ...meta
  };

  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

function serializeError(error) {
  if (!error) {
    return { message: 'Unknown error' };
  }

  return {
    name: error.name,
    message: error.message,
    code: error.code,
    dataError: error?.data?.error,
    status: error?.data?.status,
    stack: error.stack
  };
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const id = setTimeout(() => {
        clearTimeout(id);
        reject(new Error(`${label} timed out after ${ms}ms`));
      }, ms);
    })
  ]);
}

async function readRawBody(req) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

// Verify Slack request signature
function verifySlackRequest(req, body, options = {}) {
  const timestamp = req.headers['x-slack-request-timestamp'];
  const slackSignature = req.headers['x-slack-signature'];
  const secret = options.secret ?? process.env.SLACK_SIGNING_SECRET;
  const nowMs = options.nowMs ?? Date.now();

  if (!timestamp || !slackSignature || !secret || !body) {
    return false;
  }

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) {
    return false;
  }

  // Check timestamp is within 5 minutes
  const time = Math.floor(nowMs / 1000);
  if (Math.abs(time - ts) > 300) {
    return false;
  }

  const sigBasestring = `v0:${ts}:${body}`;
  const mySignature = 'v0=' + crypto
    .createHmac('sha256', secret)
    .update(sigBasestring)
    .digest('hex');

  if (mySignature.length !== slackSignature.length) {
    return false;
  }

  return crypto.timingSafeEqual(
    Buffer.from(mySignature),
    Buffer.from(slackSignature)
  );
}

function parseSlackPayload(rawBody, contentType) {
  if (contentType?.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(rawBody);
    const payloadString = params.get('payload') || '{}';
    return JSON.parse(payloadString);
  }

  if (!rawBody) {
    return {};
  }

  return JSON.parse(rawBody);
}

async function timedStep(reqId, step, fn, meta = {}) {
  const startedAt = Date.now();
  log('info', 'step_start', { reqId, step, ...meta });
  try {
    const result = await fn();
    log('info', 'step_done', { reqId, step, durationMs: Date.now() - startedAt });
    return result;
  } catch (error) {
    log('error', 'step_error', {
      reqId,
      step,
      durationMs: Date.now() - startedAt,
      error: serializeError(error)
    });
    throw error;
  }
}

// Fetch thread messages from Slack
async function getThreadMessages(channelId, threadTs) {
  const result = await withTimeout(
    slack.conversations.replies({
      channel: channelId,
      ts: threadTs,
      limit: 100
    }),
    SLACK_STEP_TIMEOUT_MS,
    'Slack conversations.replies'
  );

  return result.messages || [];
}

// Get user info for better context
async function getUserName(userId, cache) {
  if (!userId) {
    return 'Unknown';
  }

  if (cache?.has(userId)) {
    const cached = cache.get(userId);
    return typeof cached === 'string' ? cached : await cached;
  }

  const lookup = (async () => {
    try {
      const result = await slack.users.info({ user: userId });
      return result.user?.real_name || result.user?.name || 'Unknown';
    } catch {
      return 'Unknown';
    }
  })();

  if (cache) {
    cache.set(userId, lookup);
  }

  const name = await lookup;
  if (cache) {
    cache.set(userId, name);
  }

  return name;
}

// Format messages for AI processing
async function formatMessagesForAI(messages, userCache = new Map()) {
  const formatted = await Promise.all(
    messages.map(async (msg) => {
      const userName = await getUserName(msg.user, userCache);
      const timestamp = new Date(parseFloat(msg.ts) * 1000).toISOString();
      return `[${userName} at ${timestamp}]:\n${msg.text}`;
    })
  );
  return formatted.join('\n\n---\n\n');
}

// Product type labels in Linear
const PRODUCT_TYPE_LABELS = {
  'Legacy ResQ': '93ed6d82-b648-41f9-b4a9-cf936b1d3398',
  'Payments/Finance': '2c002ae9-07ff-4362-9e45-7dd848e4f914',
  'Trades CRM': 'a025cd41-feca-496d-9ffc-6b14c66918b4',
  'Trades Website': '751a2ce3-0cbe-4abb-bbb9-21a6907cb17b',
  'Requires Categorization': '3a66cbbf-28d3-4c13-be9a-1a7de78b4645'
};

// Backlog state ID
const BACKLOG_STATE_ID = '14f50544-4cf2-4562-8a0b-614731586141';

// Use OpenAI to analyze feedback and split into separate issues if needed
async function analyzeFeedback(conversationText) {
  if (!openai) {
    throw new Error('OPENAI_API_KEY is not configured');
  }
  const response = await openai.chat.completions.create({
    model: 'gpt-4o',
    max_tokens: 2048,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content: 'You are a product feedback analyst. You analyze conversations, identify distinct feature requests, and output structured JSON.'
      },
      {
        role: 'user',
        content: `Analyze this Slack conversation and extract product feedback.

CONVERSATION:
${conversationText}

IMPORTANT INSTRUCTIONS:
1. Identify if there are MULTIPLE DISTINCT feature requests in this conversation
2. If requests are closely related (same feature area, would be implemented together), group them as ONE issue
3. If requests are UNRELATED (different features, different areas), create SEPARATE issues for each
4. Each issue should be a standalone, actionable feature request

For EACH issue, provide:
- **title**: A specific, actionable title describing the feature (max 60 chars).
  - DO NOT use generic prefixes like "Enhance", "Improve", "Update"
  - DO start with an action verb: "Add", "Allow", "Enable", "Show", "Send", "Create"
  - Examples: "Add multi-technician assignment to projects", "Send monthly schedule reminder emails"
- **summary**: 2-3 sentences explaining the user need and context
- **suggestedImprovement**: The specific feature or change requested
- **keyQuotes**: 1-2 relevant quotes from the conversation
- **productType**: One of "Legacy ResQ", "Payments/Finance", "Trades CRM", "Trades Website", or "Unknown"

Product Type Definitions (IMPORTANT - read carefully):
- "Legacy ResQ" - The legacy ResQ system, ResQ Marketplace, ResQ platform. Keywords: "ResQ", "RESQ", "marketplace", "facility", "vendor"
- "Payments/Finance" - Payments, billing, invoicing, financial features for any product
- "Trades CRM" - Trades CRM system ONLY. Keywords: "Trades CRM", "technician", "project manager", "PM schedule"
- "Trades Website" - Public-facing Trades website ONLY. Keywords: "Trades website", "trades site", "public website"

CATEGORIZATION PRIORITY: If the message mentions "ResQ" or "RESQ" or "Marketplace" anywhere, it is ALWAYS "Legacy ResQ" regardless of other content.

Return JSON in this format:
{
  "issues": [
    {
      "title": "...",
      "summary": "...",
      "suggestedImprovement": "...",
      "keyQuotes": ["..."],
      "productType": "..."
    }
  ]
}

Return 1 issue if requests are related, or multiple issues if they are distinct unrelated requests.`
      }
    ]
  });

  const content = response.choices[0].message.content;
  return JSON.parse(content);
}

// Create Linear issue
async function createLinearIssue(feedback, slackLink) {
  if (!linear) {
    throw new Error('LINEAR_API_KEY is not configured');
  }

  const description = `## Summary
${feedback.summary}

## Suggested Improvement
${feedback.suggestedImprovement}

## Key Quotes
${feedback.keyQuotes.map(q => `> "${q}"`).join('\n')}

---
📎 [View original Slack thread](${slackLink})
🤖 *Summarized by AI from Slack conversation*`;

  // Determine the product type label
  const productTypeLabelId = PRODUCT_TYPE_LABELS[feedback.productType] || PRODUCT_TYPE_LABELS['Requires Categorization'];

  const issue = await linear.createIssue({
    teamId: process.env.LINEAR_TEAM_ID,
    projectId: process.env.LINEAR_PROJECT_ID,
    title: feedback.title,
    description: description,
    priority: 0, // No priority
    stateId: BACKLOG_STATE_ID,
    labelIds: [productTypeLabelId]
  });

  return issue;
}

// Generate Slack message permalink
async function getSlackPermalink(channelId, messageTs) {
  try {
    const result = await slack.chat.getPermalink({
      channel: channelId,
      message_ts: messageTs
    });
    return result.permalink;
  } catch {
    return `https://slack.com/app`;
  }
}

async function addReaction(channelId, messageTs, name = 'linear') {
  try {
    await slack.reactions.add({ name, channel: channelId, timestamp: messageTs });
  } catch (error) {
    if (error?.data?.error === 'already_reacted') {
      return;
    }
    console.error('Error adding reaction:', error);
  }
}

export default async function handler(req, res) {
  const reqId = crypto.randomUUID();

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Get raw body for signature verification
  const rawBody = await readRawBody(req);
  const contentType = req.headers['content-type'] || '';
  const slackSignature = req.headers['x-slack-signature'];
  log('info', 'request_received', {
    reqId,
    method: req.method,
    contentType,
    rawBodyLength: rawBody.length,
    slackTimestamp: req.headers['x-slack-request-timestamp'],
    slackSignatureLength: typeof slackSignature === 'string' ? slackSignature.length : undefined,
    retryNum: req.headers['x-slack-retry-num'],
    retryReason: req.headers['x-slack-retry-reason']
  });

  // Verify request is from Slack
  const signatureOk = verifySlackRequest(req, rawBody);
  log('info', 'signature_verified', { reqId, ok: signatureOk });
  if (!signatureOk) {
    return res.status(401).json({ error: 'Invalid signature' });
  }

  // Handle URL-encoded payload from Slack
  let payload;
  try {
    payload = parseSlackPayload(rawBody, contentType);
  } catch (error) {
    log('error', 'payload_parse_failed', { reqId, error: serializeError(error) });
    return res.status(400).json({ error: 'Invalid payload' });
  }

  log('info', 'payload_parsed', {
    reqId,
    type: payload.type,
    callbackId: payload.callback_id,
    channelId: payload.channel?.id,
    messageTs: payload.message?.ts
  });

  // Handle URL verification challenge
  if (payload.type === 'url_verification') {
    return res.status(200).json({ challenge: payload.challenge });
  }

  // Handle message shortcut
  if (payload.type === 'message_action' || payload.type === 'shortcut') {
    const { channel, message } = payload;
    const channelId = channel?.id;
    const messageTs = message?.ts;

    if (!channelId || !messageTs) {
      log('warn', 'missing_message_context', { reqId, channelId, messageTs });
      return res.status(200).end();
    }

    const threadTs = message?.thread_ts || messageTs;

    // Acknowledge immediately (Slack requires response within 3 seconds)
    // Use waitUntil to keep the function alive for background processing
    const backgroundWork = (async () => {
      try {
        log('info', 'processing_shortcut', { reqId, channelId, messageTs, threadTs });

        let auth;
        try {
          auth = await timedStep(reqId, 'slack_auth_test', () =>
            withTimeout(slack.auth.test(), Math.min(7000, SLACK_STEP_TIMEOUT_MS), 'Slack auth.test')
          );
          log('info', 'slack_auth_ok', { reqId, ok: auth?.ok, team: auth?.team, userId: auth?.user_id });
        } catch (error) {
          log('warn', 'slack_auth_failed', { reqId, error: serializeError(error) });
        }

        const messages = await timedStep(reqId, 'slack_conversations_replies', () =>
          getThreadMessages(channelId, threadTs),
          { channelId, threadTs }
        );
        log('info', 'slack_messages_fetched', { reqId, count: messages.length });

        if (messages.length === 0) {
          return;
        }

        // Format and analyze
        const conversationText = await timedStep(reqId, 'format_messages', () =>
          formatMessagesForAI(messages)
        );
        log('info', 'conversation_formatted', { reqId, length: conversationText.length });

        const analysis = await timedStep(reqId, 'openai_analyze', () =>
          withTimeout(analyzeFeedback(conversationText), 45000, 'OpenAI analyze')
        );
        const issues = analysis.issues || [];
        log('info', 'openai_analysis_ok', { reqId, issueCount: issues.length, titles: issues.map(i => i.title) });

        if (issues.length === 0) {
          log('warn', 'no_issues_extracted', { reqId });
          return;
        }

        // Get Slack permalink
        const slackLink = await timedStep(reqId, 'slack_get_permalink', () =>
          withTimeout(getSlackPermalink(channelId, threadTs), Math.min(7000, SLACK_STEP_TIMEOUT_MS), 'Slack getPermalink')
        );
        log('info', 'slack_permalink_ok', { reqId });

        // Create Linear issues (one for each distinct request)
        const createdIssues = [];
        for (const feedback of issues) {
          const issueResult = await timedStep(reqId, 'linear_create_issue', () =>
            withTimeout(createLinearIssue(feedback, slackLink), 15000, 'Linear createIssue')
          );
          const issue = await issueResult.issue;
          createdIssues.push(issue);
          log('info', 'linear_issue_ok', { reqId, issueId: issue?.id, title: feedback.title });
        }

        log('info', 'all_issues_created', { reqId, count: createdIssues.length });

        await timedStep(reqId, 'slack_add_reaction', () =>
          withTimeout(addReaction(channelId, messageTs), Math.min(7000, SLACK_STEP_TIMEOUT_MS), 'Slack add reaction')
        );

      } catch (error) {
        log('error', 'processing_failed', { reqId, error: serializeError(error) });
      }
    })();

    waitUntil(backgroundWork);
    return res.status(200).end();
  }

  return res.status(400).json({ error: 'Unhandled event type' });
}

// Vercel config for raw body access
export const config = {
  api: {
    bodyParser: false
  }
};

export const __testables = {
  verifySlackRequest,
  parseSlackPayload,
  withTimeout
};
