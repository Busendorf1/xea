import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

type Handler = (msg: { payload?: unknown }) => void;

const eventHandlers = new Map<string, Handler[]>();
let subscribeCalls = 0;
let channelCalls = 0;
const removeChannel = vi.fn().mockResolvedValue("ok");

const mockChannel = {
  state: "closed",
  on: vi.fn((type: string, filter: { event: string }, handler: Handler) => {
    if (type === "broadcast") {
      const list = eventHandlers.get(filter.event) || [];
      list.push(handler);
      eventHandlers.set(filter.event, list);
    }
    return mockChannel;
  }),
  subscribe: vi.fn(() => {
    if (mockChannel.state === "joined" || mockChannel.state === "joining") {
      throw new Error(
        "tried to subscribe multiple times. 'subscribe' can only be called a single time per channel instance"
      );
    }
    subscribeCalls += 1;
    mockChannel.state = "joined";
    return mockChannel;
  }),
};

vi.mock("@/lib/supabaseClient", () => ({
  default: {
    channel: vi.fn(() => {
      channelCalls += 1;
      return mockChannel;
    }),
    removeChannel,
  },
}));

describe("userBroadcastHub shared ref-counted channel", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    eventHandlers.clear();
    subscribeCalls = 0;
    channelCalls = 0;
    mockChannel.state = "closed";
    removeChannel.mockClear();
    mockChannel.on.mockClear();
    mockChannel.subscribe.mockClear();
  });

  afterEach(async () => {
    const { resetUserBroadcastHubForTests } = await import("../realtime/userBroadcastHub");
    resetUserBroadcastHubForTests();
    vi.useRealTimers();
  });

  it("calls supabase.channel and .subscribe() only once across notification, balance_update, profile_update, and monetization_updated", async () => {
    const { subscribeUserBroadcast } = await import("../realtime/userBroadcastHub");
    const notif = vi.fn();
    const balance = vi.fn();
    const profile = vi.fn();
    const monetize = vi.fn();

    const u1 = subscribeUserBroadcast("Alice@Paayh.com", "notification", notif);
    const u2 = subscribeUserBroadcast("alice@paayh.com", "balance_update", balance);
    const u3 = subscribeUserBroadcast("alice@paayh.com", "profile_update", profile);
    const u4 = subscribeUserBroadcast("alice@paayh.com", "monetization_updated", monetize);

    expect(channelCalls).toBe(1);
    expect(subscribeCalls).toBe(1);

    // Emit events and verify fan-out
    eventHandlers.get("notification")?.forEach((fn) => fn({ payload: { title: "Hi" } }));
    eventHandlers.get("balance_update")?.forEach((fn) => fn({ payload: { balance: 100 } }));
    eventHandlers.get("profile_update")?.forEach((fn) => fn({ payload: { mutual_count: 2 } }));
    eventHandlers.get("monetization_updated")?.forEach((fn) => fn({ payload: { clicksCount: 500 } }));

    expect(notif).toHaveBeenCalledWith({ payload: { title: "Hi" } });
    expect(balance).toHaveBeenCalledWith({ payload: { balance: 100 } });
    expect(profile).toHaveBeenCalledWith({ payload: { mutual_count: 2 } });
    expect(monetize).toHaveBeenCalledWith({ payload: { clicksCount: 500 } });

    // Partial unmount must not remove the shared channel
    u1();
    u2();
    vi.advanceTimersByTime(500);
    expect(removeChannel).not.toHaveBeenCalled();

    // Unmounting remaining subscribers removes the channel after debounce
    u3();
    u4();
    expect(removeChannel).not.toHaveBeenCalled();
    vi.advanceTimersByTime(150);
    expect(removeChannel).toHaveBeenCalledTimes(1);
  });

  it("reuses the live channel across synchronous StrictMode unmount/remount without double-subscribing", async () => {
    const { subscribeUserBroadcast } = await import("../realtime/userBroadcastHub");
    const h1 = vi.fn();
    const h2 = vi.fn();

    const u1 = subscribeUserBroadcast("bob@paayh.com", "notification", h1);
    u1();
    // Remount immediately before debounce fires
    const u2 = subscribeUserBroadcast("bob@paayh.com", "notification", h2);
    vi.advanceTimersByTime(500);

    expect(channelCalls).toBe(1);
    expect(subscribeCalls).toBe(1);
    expect(removeChannel).not.toHaveBeenCalled();

    eventHandlers.get("notification")?.forEach((fn) => fn({ payload: { title: "Ping" } }));
    expect(h1).not.toHaveBeenCalled();
    expect(h2).toHaveBeenCalledWith({ payload: { title: "Ping" } });

    u2();
    vi.advanceTimersByTime(150);
    expect(removeChannel).toHaveBeenCalledTimes(1);
  });
});
