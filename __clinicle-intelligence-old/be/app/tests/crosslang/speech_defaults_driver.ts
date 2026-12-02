// Prints the Node server's own `stt` defaults (stt-config.ts STT_DEFAULTS) for test_speech_defaults_parity.py.
import { STT_DEFAULTS } from "../../../ai/server/stt-config.ts";

process.stdout.write(JSON.stringify(STT_DEFAULTS));
