import { Buffer } from 'node:buffer';
import process from 'node:process';

const globalObject = globalThis as Record<string, unknown>;
if (typeof globalObject.Buffer === 'undefined') globalObject.Buffer = Buffer;
if (typeof globalObject.process === 'undefined') globalObject.process = process;
