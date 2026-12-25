/**
 * ==============================================================================
 * GMAIL MCP SERVER
 * ==============================================================================
 *
 * Model Context Protocol server for Gmail sending functionality.
 * Combines MCP JSON-RPC protocol with HTTP endpoints for OAuth token management.
 *
 * ARCHITECTURE:
 * 1. MCP Protocol: Receives JSON-RPC messages via stdin from Claude Desktop
 * 2. HTTP Server: Accepts OAuth tokens from Chrome extension
 * 3. Gmail API: Sends emails using stored OAuth token
 *
 * @author Scott Gross
 * @version 1.0.0
 */

const readline = require('readline');
const http = require('http');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { stripBannedDashes } = require('./textSanitize');

// ==============================================================================
// CONFIGURATION AND GLOBALS
// ==============================================================================

const CONFIG_PATH = path.resolve(__dirname, 'gmail_mcp_config.json');
console.error(`[Gmail MCP] Loading config from: ${CONFIG_PATH}`);

let config;
try {
    config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    console.error(`[Gmail MCP] Config loaded successfully`);
} catch (error) {
    console.error(`[Gmail MCP] FATAL: Failed to load config: ${error.message}`);
    process.exit(1);
}

// Token storage - expires after 1 hour
let oauthToken = null;
let tokenExpiry = null;

// Token refresh interval - validates token every 45 minutes
let tokenRefreshInterval = null;

// ==============================================================================
// HTTP SERVER (for Chrome extension communication)
// ==============================================================================

/**
 * Create HTTP server for health checks and OAuth token reception
 */
function createHttpServer() {
    const server = http.createServer((req, res) => {
        // Enable CORS for Chrome extension
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

        // Handle preflight requests
        if (req.method === 'OPTIONS') {
            res.writeHead(200);
            res.end();
            return;
        }

        // GET /health - Health check endpoint
        if (req.method === 'GET' && req.url === '/health') {
            handleHealthCheck(req, res);
            return;
        }

        // GET /token - Share token with sibling instances
        if (req.method === 'GET' && req.url === '/token') {
            handleTokenRequest(req, res);
            return;
        }

        // POST /gmail-authorize - Receive OAuth token from extension
        if (req.method === 'POST' && req.url === '/gmail-authorize') {
            handleAuthorize(req, res);
            return;
        }

        // 404 for unknown routes
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
    });

    const port = config.http?.port || 3001;

    server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
            console.error(`[Gmail MCP] Port ${port} already in use — another instance owns the HTTP server. MCP stdio will still work.`);
        } else {
            console.error(`[Gmail MCP] HTTP server error: ${err.message}`);
        }
    });

    server.listen(port, '127.0.0.1', () => {
        console.error(`[Gmail MCP] HTTP server listening on http://127.0.0.1:${port}`);
    });

    return server;
}

/**
 * Handle health check requests
 * Returns server status and token validity
 */
function handleHealthCheck(req, res) {
    const hasValidToken = oauthToken && tokenExpiry && Date.now() < tokenExpiry;

    const response = {
        status: 'ok',
        service: 'gmail-mcp',
        version: '1.0.0',
        tokenValid: hasValidToken,
        tokenExpiry: tokenExpiry ? new Date(tokenExpiry).toISOString() : null
    };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));

    console.error(`[Gmail MCP] Health check - Token valid: ${hasValidToken}`);
}

/**
 * Handle token request from sibling instances
 * Returns the current OAuth token if valid
 */
function handleTokenRequest(req, res) {
    const hasValidToken = oauthToken && tokenExpiry && Date.now() < tokenExpiry;

    if (!hasValidToken) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'No valid token' }));
        return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ token: oauthToken, expiry: tokenExpiry }));
    console.error('[Gmail MCP] Token shared with sibling instance');
}

/**
 * Read the seller's Gmail address from DOCS/VALUE_PROP.md (**Email:** ...).
 * Used so drafts always land in the seller's configured account.
 */
function getSellerEmail() {
    try {
        const vpPath = path.resolve(__dirname, '..', '..', 'DOCS', 'VALUE_PROP.md');
        const txt = fs.readFileSync(vpPath, 'utf8');
        const m = txt.match(/\*\*Email:\*\*\s*([^\s\r\n]+@[^\s\r\n]+)/i);
        return m ? m[1].trim().toLowerCase() : '';
    } catch (_) {
        return '';
    }
}

/**
 * Try to fetch token from the primary instance on port 7000 (or configured port).
 * Requests the seller's specific account (?account=<VALUE_PROP email>) first so
 * multi-profile Chrome setups never drop drafts in the wrong Google account.
 */
async function fetchTokenFromPrimary() {
    const port = config.http?.port || 3001;
    const want = getSellerEmail();
    try {
        if (want) {
            try {
                const r = await axios.get(`http://127.0.0.1:${port}/token?account=${encodeURIComponent(want)}`, { timeout: 3000 });
                if (r.data?.token) {
                    oauthToken = r.data.token;
                    tokenExpiry = r.data.expiry || (Date.now() + 45 * 60 * 1000);
                    console.error(`[Gmail MCP] Token fetched from primary for ${want}`);
                    return true;
                }
            } catch (err) {
                const status = err.response && err.response.status;
                const data = (err.response && err.response.data) || {};
                if (status && data.error !== 'Not found') {
                    console.error(`[Gmail MCP] No token for ${want} on :${port}${data.accounts ? ` (holds: ${data.accounts.join(', ')})` : ''}`);
                    return false;
                }
            }
        }
        const response = await axios.get(`http://127.0.0.1:${port}/token`, { timeout: 2000 });
        if (response.data?.token) {
            oauthToken = response.data.token;
            tokenExpiry = response.data.expiry || (Date.now() + 45 * 60 * 1000);
            console.error('[Gmail MCP] Token fetched from primary instance');
            return true;
        }
    } catch (error) {
        console.error(`[Gmail MCP] Could not fetch token from primary: ${error.message}`);
    }
    return false;
}

/**
 * Validate token against Gmail API to check if it's actually still valid
 * Chrome tokens can expire before our local timer thinks they should
 * @returns {Promise<boolean>} True if token is valid
 */
async function validateTokenWithGmail() {
    if (!oauthToken) return false;

    try {
        const response = await axios.get('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
            headers: { 'Authorization': `Bearer ${oauthToken}` },
            timeout: 5000
        });
        return response.status === 200;
    } catch (error) {
        console.error(`[Gmail MCP] Token validation failed: ${error.message}`);
        return false;
    }
}

/**
 * Handle OAuth token authorization from Chrome extension
 * Stores token with 1-hour expiry and sets up periodic validation
 */
function handleAuthorize(req, res) {
    let body = '';

    req.on('data', chunk => {
        body += chunk.toString();
    });

    req.on('end', async () => {
        try {
            const data = JSON.parse(body);

            if (!data.token) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Missing token' }));
                return;
            }

            // Store token with 1-hour expiry
            oauthToken = data.token;
            tokenExpiry = Date.now() + (60 * 60 * 1000); // 1 hour from now

            // Validate token immediately to confirm it works
            const isValid = await validateTokenWithGmail();
            if (!isValid) {
                oauthToken = null;
                tokenExpiry = null;
                console.error('[Gmail MCP] Token received but failed Gmail API validation');
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Token failed Gmail API validation. Try revoking and re-authorizing.' }));
                return;
            }

            console.error(`[Gmail MCP] OAuth token received and validated, expires at ${new Date(tokenExpiry).toISOString()}`);

            // Set up periodic token validation (every 45 minutes)
            // This catches early expiration from Chrome/Google side
            if (tokenRefreshInterval) clearInterval(tokenRefreshInterval);
            tokenRefreshInterval = setInterval(async () => {
                if (!oauthToken) {
                    clearInterval(tokenRefreshInterval);
                    return;
                }
                const stillValid = await validateTokenWithGmail();
                if (!stillValid) {
                    console.error('[Gmail MCP] Token expired during periodic check, clearing token');
                    oauthToken = null;
                    tokenExpiry = null;
                    clearInterval(tokenRefreshInterval);
                }
            }, 45 * 60 * 1000); // Check every 45 minutes

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                success: true,
                expiresAt: new Date(tokenExpiry).toISOString(),
                validated: true
            }));

        } catch (error) {
            console.error(`[Gmail MCP] Error parsing authorize request: ${error.message}`);
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid JSON' }));
        }
    });
}

// ==============================================================================
// MCP PROTOCOL HANDLERS
// ==============================================================================

/**
 * Handle MCP initialization request
 */
function handleInitialize(id) {
    console.error('[Gmail MCP] Handling initialize request');

    return {
        jsonrpc: '2.0',
        id: id,
        result: {
            protocolVersion: "2025-06-18",
            capabilities: {
                tools: {}
            },
            serverInfo: {
                name: "gmail-mcp",
                version: "1.0.0"
            }
        }
    };
}

/**
 * Handle tools list request
 */
function handleToolsList(id) {
    console.error('[Gmail MCP] Handling tools/list request');

    return {
        jsonrpc: '2.0',
        id: id,
        result: {
            tools: [
                {
                    name: 'gmail_send',
                    description: 'Create a Gmail DRAFT of an outreach email. This tool NEVER sends mail: every call lands in the user\'s Drafts folder, where THE USER reviews and sends it manually. That is by design and cannot be changed by any argument. Creating the draft consumes the leed (the client is procedurally marked sent/cold). Supports plain text and file attachments.',
                    inputSchema: {
                        type: 'object',
                        properties: {
                            to: {
                                type: 'string',
                                description: 'Recipient email address'
                            },
                            subject: {
                                type: 'string',
                                description: 'Email subject line'
                            },
                            body: {
                                type: 'string',
                                description: 'Email body (plain text)'
                            },
                            cc: {
                                type: 'string',
                                description: 'CC recipients (comma-separated)'
                            },
                            bcc: {
                                type: 'string',
                                description: 'BCC recipients (comma-separated)'
                            },
                            draft: {
                                type: 'boolean',
                                description: 'IGNORED. Every call creates a draft regardless of this flag; the server is hard-gated draft-only. Passing draft=false does NOT send.'
                            },
                            attachments: {
                                type: 'array',
                                description: 'Optional file attachments. Each attachment must have: filename (string), content (base64 string), contentType (MIME type like "application/pdf" or "image/png")',
                                items: {
                                    type: 'object',
                                    properties: {
                                        filename: {
                                            type: 'string',
                                            description: 'Filename with extension'
                                        },
                                        content: {
                                            type: 'string',
                                            description: 'Base64 encoded file content'
                                        },
                                        contentType: {
                                            type: 'string',
                                            description: 'MIME type (application/pdf, image/png, image/jpeg, etc.)'
                                        }
                                    },
                                    required: ['filename', 'content', 'contentType']
                                }
                            }
                        },
                        required: ['to', 'subject', 'body']
                    }
                }
            ]
        }
    };
}

/**
 * Handle tool call request
 * Sends email via Gmail API using stored OAuth token
 */
async function handleToolCall(id, params) {
    console.error('[Gmail MCP] Handling tool call');

    // Check if we have a valid token, try fetching from primary if not
    let hasValidToken = oauthToken && tokenExpiry && Date.now() < tokenExpiry;

    if (!hasValidToken) {
        console.error('[Gmail MCP] No local token, attempting to fetch from primary instance...');
        const fetched = await fetchTokenFromPrimary();
        hasValidToken = fetched && oauthToken && tokenExpiry && Date.now() < tokenExpiry;
    }

    if (!hasValidToken) {
        return createErrorResponse(id, -32001, 'No valid OAuth token. Please authorize from Chrome extension first.');
    }

    // Extract email parameters from tool call
    const args = params.arguments || {};
    const { to, subject, body, cc, bcc, draft, attachments } = args;

    if (!to || !subject || !body) {
        return createErrorResponse(id, -32602, 'Missing required parameters: to, subject, body');
    }

    // WRONG-ACCOUNT CHECK: verify the OAuth token belongs to VALUE_PROP's **Email:** account
    // so drafts never silently land in another Chrome profile's Gmail Drafts folder.
    const wantAccount = getSellerEmail();
    if (wantAccount) {
        try {
            const prof = await axios.get('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
                headers: { 'Authorization': `Bearer ${oauthToken}` },
                timeout: 8000
            });
            const got = String(prof.data?.emailAddress || '').trim().toLowerCase();
            if (got && got !== wantAccount) {
                return createErrorResponse(id, -32001, `Gmail is authorized as ${got}, not ${wantAccount}. Authorize ${wantAccount} in the Leedz Chrome extension and retry.`);
            }
        } catch (err) {
            if (err.response && (err.response.status === 401 || err.response.status === 403)) {
                oauthToken = null;
                tokenExpiry = null;
                return createErrorResponse(id, -32001, 'OAuth token expired. Click Authorize Gmail in the Leedz Chrome extension and retry.');
            }
        }
    }

    try {
        // HARD GATE — DRAFT-ONLY (standing rule 2026-08-05). An orchestrator model
        // ANNOUNCED "I will create drafts for review" and then live-SENT five outreach
        // emails to real prospects in one turn. Prompt prose cannot prevent that; this
        // line does. Every gmail_send from PRECRIME creates a DRAFT, no matter what the
        // model passes for `draft` -- the user reviews and sends from the Gmail Drafts
        // folder. Real direct sends require the OPERATOR to set PRECRIME_GMAIL_ALLOW_SEND=1
        // in the environment before launch (no launcher sets it): a human decision at the
        // shell, unreachable from any tool argument or prompt.
        const SEND_ALLOWED = process.env.PRECRIME_GMAIL_ALLOW_SEND === '1';
        const isDraft = SEND_ALLOWED ? (draft === true) : true;
        if (!SEND_ALLOWED && draft === false) {
            console.error('[Gmail MCP] HARD GATE: direct-send request forced to DRAFT (PRECRIME is draft-only).');
        }
        const action = isDraft ? 'Creating draft' : 'Sending email';
        console.error(`[Gmail MCP] ${action} to ${to}${attachments ? ` with ${attachments.length} attachment(s)` : ''}`);

        // PROCEDURAL DASH FILTER — the last-mile choke point (standing rule 2026-07-13).
        // The outreach-drafter skill's prose "HARD RULE: no em/en dash" is advisory and the
        // model repeatedly ignored it. Every send/draft path (drafter, show-hot-leedz interactive
        // edits, headless_flow) converges here before touching Gmail, so a regex filter HERE
        // guarantees zero em/en dashes leave the system regardless of which skill or model wrote
        // the text -- no prompt can talk its way past it.
        const stripHidden = (t) => String(t).replace(/[\p{Cf}\u00AD]/gu, '').replace(/[\u00A0\u202F\u2007]/g, ' ');
        const subjectClean = stripHidden(stripBannedDashes(subject));
        const bodyClean = stripHidden(stripBannedDashes(body));
        if (subjectClean !== subject || bodyClean !== body) {
            console.error('[Gmail MCP] dash-filter: em/en dash or double-hyphen replaced with comma before send.');
        }

        // Build MIME email message
        const mimeMessage = buildMimeMessage(to, subjectClean, bodyClean, cc, bcc, attachments);

        // Send via Gmail API or create draft
        const result = await sendGmailMessage(mimeMessage, isDraft);

        const successMsg = isDraft
            ? `DRAFT created for ${to} (NOT sent -- this server is draft-only; the user reviews and sends it from the Gmail Drafts folder). Draft ID: ${result}. Report this to the user as a DRAFT, never as a sent email.`
            : `Email sent successfully to ${to}. Message ID: ${result}`;

        console.error(`[Gmail MCP] ${successMsg}`);

        // OUTREACH RECORD -- SYNCHRONOUS (2026-08-08, the rich@aitkenlaw incident).
        // Drafting IS contacting. The client is marked "sent" RIGHT HERE, RIGHT NOW,
        // and we WAIT for the answer. The old fire-and-forget version lost the stamp
        // whenever the pipeline server hiccuped, so contacted leedz resurfaced as hot
        // forever. If this fails now, the tool result SAYS SO LOUDLY so it is visible
        // in the session, not buried in a log.
        const primaryTo = String(to || '').split(',')[0].trim();
        let markNote = '';
        if (primaryTo) {
            const rpcBody = JSON.stringify({
                jsonrpc: '2.0', id: 'gmail-mark-sent', method: 'tools/call',
                params: { name: 'pipeline', arguments: { action: 'mark_sent', email: primaryTo } }
            });
            try {
                await axios.post(`http://127.0.0.1:${process.env.PRECRIME_PORT || 5179}/mcp`, rpcBody, {
                    headers: { 'Content-Type': 'application/json' }, timeout: 8000
                });
                console.error(`[Gmail MCP] mark_sent recorded for ${primaryTo} (${isDraft ? 'draft' : 'send'})`);
            } catch (e) {
                markNote = ` *** WARNING: could not mark ${primaryTo} as contacted in the PreCrime DB (${e.message}). Run: pipeline mark_sent email=${primaryTo} -- otherwise this leed WILL resurface as hot.`;
                console.error(`[Gmail MCP] ${markNote}`);
            }
        }

        return createSuccessResponse(id, successMsg + markNote);

    } catch (error) {
        console.error(`[Gmail MCP] Failed to send email: ${error.message}`);

        // If 401 Unauthorized, the token has expired early - clear it and give a clear message
        if (error.response && error.response.status === 401) {
            console.error('[Gmail MCP] Token rejected by Gmail API (401), clearing stored token');
            oauthToken = null;
            tokenExpiry = null;
            if (tokenRefreshInterval) clearInterval(tokenRefreshInterval);
            return createErrorResponse(id, -32001, 'OAuth token expired. Please re-authorize from Chrome extension (click Enable Gmail or Refresh Gmail).');
        }

        return createErrorResponse(id, -32603, `Failed to send email: ${error.message}`);
    }
}

/**
 * Generate unique MIME boundary string
 * @returns {string} Unique boundary identifier
 */
function generateBoundary() {
    return `boundary_${Date.now()}_${Math.random().toString(36).substring(7)}`;
}

/**
 * Encode a header value as an RFC 2047 "encoded-word" when it contains any non-ASCII
 * character, so UTF-8 subjects (em dashes, accents, curly quotes) survive instead of
 * corrupting to mojibake (e.g. an em dash arriving as "a-EUR-quote"). Pure-ASCII values
 * are returned unchanged so ordinary subjects stay human-readable in the raw message.
 * @param {string} value - raw header value
 * @returns {string} the same value, or a =?UTF-8?B?...?= encoded-word
 */
function encodeHeader(value) {
    const s = String(value == null ? '' : value);
    if (/^[\x00-\x7F]*$/.test(s)) return s;
    return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

/**
 * Base64-encode a UTF-8 body, wrapped to 76-char lines (RFC 2045). Paired with a
 * `Content-Transfer-Encoding: base64` header, this guarantees every mail client decodes
 * the exact UTF-8 bytes, so em dashes, accented names, and smart quotes render correctly
 * instead of being misread as Latin-1. Replaces sending raw UTF-8 under an implicit 7bit
 * encoding (the cause of the "a-EUR-quote" garbage).
 * @param {string} text - UTF-8 body text
 * @returns {string} CRLF-wrapped base64
 */
function encodeBodyBase64(text) {
    const b64 = Buffer.from(String(text == null ? '' : text), 'utf8').toString('base64');
    return b64.replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

/**
/**
 * Build RFC 2822 MIME email message
 * Supports plain text emails and multipart messages with attachments
 * @param {string} to - Recipient email
 * @param {string} subject - Email subject
 * @param {string} body - Email body (plain text)
 * @param {string} cc - CC recipients (optional)
 * @param {string} bcc - BCC recipients (optional)
 * @param {Array} attachments - File attachments (optional)
 * @returns {string} MIME formatted email message
 */
function buildMimeMessage(to, subject, body, cc, bcc, attachments) {
    const lines = [];

    // Required headers. Subject is RFC 2047-encoded when it contains non-ASCII so it does
    // not corrupt; addresses are ASCII and pass through as-is.
    lines.push(`To: ${to}`);
    lines.push(`Subject: ${encodeHeader(subject)}`);

    // Optional headers
    if (cc) lines.push(`Cc: ${cc}`);
    if (bcc) lines.push(`Bcc: ${bcc}`);

    // MIME version
    lines.push('MIME-Version: 1.0');

    // If no attachments, use simple text/plain format
    if (!attachments || attachments.length === 0) {
        lines.push('Content-Type: text/plain; charset="UTF-8"');
        lines.push('Content-Transfer-Encoding: base64');
        lines.push('');
        lines.push(encodeBodyBase64(body));
        return lines.join('\r\n');
    }

    // With attachments, use multipart/mixed format
    const boundary = generateBoundary();
    lines.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
    lines.push('');

    // Part 1: Text body (base64 UTF-8 so all characters render correctly)
    lines.push(`--${boundary}`);
    lines.push('Content-Type: text/plain; charset="UTF-8"');
    lines.push('Content-Transfer-Encoding: base64');
    lines.push('');
    lines.push(encodeBodyBase64(body));
    lines.push('');

    // Part 2+: Each attachment
    for (const attachment of attachments) {
        lines.push(`--${boundary}`);
        lines.push(`Content-Type: ${attachment.contentType}; name="${attachment.filename}"`);
        lines.push(`Content-Disposition: attachment; filename="${attachment.filename}"`);
        lines.push('Content-Transfer-Encoding: base64');
        lines.push('');
        lines.push(attachment.content);
        lines.push('');
    }

    // End boundary
    lines.push(`--${boundary}--`);

    return lines.join('\r\n');
}

/**
 * Send email via Gmail API or create draft
 * @param {string} mimeMessage - RFC 2822 formatted message
 * @param {boolean} isDraft - If true, create draft instead of sending
 * @returns {Promise<string>} Gmail message ID or draft ID
 */
async function sendGmailMessage(mimeMessage, isDraft = false) {
    // Base64url encode the message (explicit UTF-8; the body/subject are already ASCII-safe
    // after base64 + RFC 2047 encoding, but be explicit so nothing downstream reinterprets).
    const encodedMessage = Buffer.from(mimeMessage, 'utf8')
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');

    // Choose endpoint and payload based on draft flag
    const endpoint = isDraft
        ? 'https://gmail.googleapis.com/gmail/v1/users/me/drafts'
        : 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

    const payload = isDraft
        ? { message: { raw: encodedMessage } }
        : { raw: encodedMessage };

    // Call Gmail API
    const response = await axios.post(
        endpoint,
        payload,
        {
            headers: {
                'Authorization': `Bearer ${oauthToken}`,
                'Content-Type': 'application/json'
            }
        }
    );

    return response.data.id;
}

/**
 * Create successful JSON-RPC response
 */
function createSuccessResponse(id, text) {
    return {
        jsonrpc: '2.0',
        id: id,
        result: {
            content: [{
                type: 'text',
                text: text
            }]
        }
    };
}

/**
 * Create JSON-RPC error response
 */
function createErrorResponse(id, code, message) {
    return {
        jsonrpc: '2.0',
        id: id,
        error: {
            code: code,
            message: message
        }
    };
}

/**
 * Route JSON-RPC request to appropriate handler
 */
async function processJsonRpcRequest(request) {
    const { id, method, params } = request;

    switch (method) {
        case 'initialize':
            return handleInitialize(id);

        case 'tools/list':
            return handleToolsList(id);

        case 'tools/call':
            return await handleToolCall(id, params);

        case 'notifications/initialized':
            return null; // No response needed

        default:
            console.error(`[Gmail MCP] Unknown method: ${method}`);
            return createErrorResponse(id, -32601, 'Method not found');
    }
}

/**
 * Send JSON-RPC response to stdout
 */
function sendJsonRpcResponse(response) {
    if (response) {
        process.stdout.write(JSON.stringify(response) + '\n');
    }
}

/**
 * Handle incoming input line from stdin
 */
async function handleInputLine(line) {
    const trimmed = line.trim();

    // Ignore empty lines and non-JSON
    if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
        return;
    }

    try {
        const request = JSON.parse(trimmed);
        const response = await processJsonRpcRequest(request);
        sendJsonRpcResponse(response);
    } catch (error) {
        console.error(`[Gmail MCP] Error processing request: ${error.message}`);
        sendJsonRpcResponse(createErrorResponse('error', -32603, 'Internal error'));
    }
}

// ==============================================================================
// SERVER LIFECYCLE
// ==============================================================================

/**
 * Start the Gmail MCP server
 */
function startServer() {
    console.error('[Gmail MCP] Starting Gmail MCP server...');

    // Start HTTP server for extension communication
    createHttpServer();

    // Set up readline for MCP protocol (stdin/stdout)
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: false
    });

    rl.on('line', handleInputLine);

    process.on('SIGINT', () => {
        console.error('[Gmail MCP] Shutting down...');
        rl.close();
        process.exit(0);
    });

    console.error('[Gmail MCP] Server ready');
}

// ==============================================================================
// SERVER STARTUP
// ==============================================================================

startServer();
