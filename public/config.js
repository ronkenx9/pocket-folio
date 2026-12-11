// Deploy-time switch. "sample" is the separate static preview and never calls the store.
// Leave "local" for the Fiber checkout. A dead local API must stay an error, not a sample.
window.POCKET_FOLIO_MODE = "local";
