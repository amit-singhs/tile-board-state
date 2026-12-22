/**
 * mimOE entry point of the board-state mim.
 *
 * mimOE calls this once per HTTP request with its context object
 * ({ env, info, storage, http }), the request and the response. The same file
 * is loaded by dev-server/ against a compatible context, so what runs locally
 * is what gets deployed.
 */
import { handle } from './app.js';

/* global mimikModule */
mimikModule.exports = function (context, req, res) {
  handle(context, req, res);
};
