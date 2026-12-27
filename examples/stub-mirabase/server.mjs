// Runs the Mirabase stand-in for examples in other languages: prints its address, then serves until it is stopped.
import { startStub } from "./stub.mjs";

console.log((await startStub()).url);
