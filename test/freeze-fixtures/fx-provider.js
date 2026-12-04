// One provider registration per session (C5). The factory-time call is the
// factory state `providerState` reports; the session_start one is the counted
// per-session registration shape fallback-provider had (36 per child).
export default function (pi) {
  const register = () =>
    pi.registerProvider("fx-freeze-provider", {
      name: "Freeze fixture provider",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "fixture",
      api: "openai-completions",
      models: [
        {
          id: "fx-model",
          name: "fx model",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 1000,
          maxTokens: 100,
        },
      ],
    });
  register();
  pi.on("session_start", async () => {
    register();
  });
}
