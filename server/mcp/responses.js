// responses.js -- JSON-RPC response builders + helpers, extracted from
// mcp_server.js. Pure formatting utilities (no prisma/config/logging deps):
// success/error envelopes, stdout writer, BigInt-safe stringify, JSON sniff.
'use strict';

// ============================================================================
// JSON-RPC RESPONSE UTILITIES
// ============================================================================

/**
 * Check if text looks like JSON (starts with { or [)
 */
function looksLikeJson(text) {
    const trimmed = text.trim();
    return trimmed.startsWith('{') || trimmed.startsWith('[');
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
 * Send JSON-RPC response to stdout
 */
function sendJsonRpcResponse(response) {
    process.stdout.write(JSON.stringify(response) + '\n');
}

/**
 * JSON.stringify with BigInt safety. Prisma returns BigInt for Int64 fields
 * (e.g. sharedAt). Standard JSON.stringify throws on BigInt.
 */
function safeJson(obj) {
    return JSON.stringify(obj, (key, val) => typeof val === 'bigint' ? Number(val) : val, 2);
}

/**
 * SHOWN TO THE USER BY THE CLIENT ITSELF (2026-11-27). goose's terminal prints tool CALLS,
 * not tool RESULTS: the user saw only what the chat model chose to repeat, and a cheap model
 * answered a 55-row search with "The search returned 55 bookings." MCP audience annotations
 * let the client print the text directly. content[0] stays the full text (launcher + scripts
 * read content[0].text); the second block tells the model not to repeat it.
 */
function createUserVisibleResponse(id, text) {
    return {
        jsonrpc: '2.0',
        id: id,
        result: {
            content: [
                { type: 'text', text, annotations: { audience: ['user', 'assistant'], priority: 1.0 } },
                { type: 'text', text: 'The text above is ALREADY ON THE SCREEN for the user. Do not repeat or summarize it. Reply in one short line at most, or say nothing.', annotations: { audience: ['assistant'], priority: 0.0 } }
            ]
        }
    };
}

module.exports = { looksLikeJson, createSuccessResponse, createUserVisibleResponse, createErrorResponse, sendJsonRpcResponse, safeJson };
