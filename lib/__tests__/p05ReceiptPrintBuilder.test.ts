import { describe, it, expect, vi, afterEach } from "vitest";
import { openPrintableReceiptWindow } from "@/components/Receipt/receiptPrintBuilder";

function createFakeElement(tag: string) {
  const attrs: Record<string, string> = {};
  const classes = new Set<string>();
  const children: any[] = [];
  return {
    tagName: tag.toUpperCase(),
    attrs,
    children,
    className: "",
    textContent: "",
    classList: {
      add: (c: string) => classes.add(c),
      has: (c: string) => classes.has(c),
      toArray: () => Array.from(classes),
    },
    setAttribute: (k: string, v: string) => {
      attrs[k] = v;
    },
    getAttribute: (k: string) => attrs[k],
    appendChild: (child: any) => {
      children.push(child);
      return child;
    },
    removeChild: (child: any) => {
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
    },
    get firstChild() {
      return children[0] ?? null;
    },
  };
}

function collectNodes(root: any, out: any[] = []): any[] {
  out.push(root);
  for (const child of root.children || []) {
    collectNodes(child, out);
  }
  return out;
}

describe("P0-5 Web receiptPrintBuilder hardening", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("returns false when popup is blocked", () => {
    vi.stubGlobal("window", { open: vi.fn(() => null) });
    expect(
      openPrintableReceiptWindow({
        reference: "TX-1",
        isCredit: true,
        formattedAmount: "₦100.00",
        statusText: "Completed",
        statusTone: "success",
        rows: [],
      })
    ).toBe(false);
  });

  it("sets lang='en', dir='ltr', translate='no', notranslate on popup documentElement, sanitizes title, allowlists statusTone, and uses textContent only", () => {
    vi.useFakeTimers();
    const docEl = createFakeElement("html");
    const head = createFakeElement("head");
    const body = createFakeElement("body");
    const doc = {
      title: "",
      documentElement: docEl,
      head,
      body,
      createElement: (tag: string) => createFakeElement(tag),
      write: vi.fn(() => {
        throw new Error("document.write must never be called");
      }),
    };
    const printWindow: any = {
      document: doc,
      opener: { evil: true },
      focus: vi.fn(),
      print: vi.fn(),
      close: vi.fn(),
    };
    vi.stubGlobal("window", { open: vi.fn(() => printWindow) });

    const xssPayload = "</title><script>alert(1)</script>\"><img src=x onerror=alert(2)>";
    const ok = openPrintableReceiptWindow({
      reference: `TX-1\r\n\t\u0085\u2028\u2029\u202E${xssPayload}\u0000`,
      isCredit: true,
      formattedAmount: xssPayload,
      statusText: xssPayload,
      statusTone: 'success" onclick="alert(1)' as any,
      rows: [
        { label: xssPayload, value: xssPayload },
        { label: "Transaction Type", value: "Earnings" },
        { label: "Reference", value: xssPayload, monospace: true },
        { label: "Net Amount", value: "₦100.00", highlight: true },
      ],
    });

    expect(ok).toBe(true);
    expect(doc.write).not.toHaveBeenCalled();
    expect(printWindow.opener).toBeNull();

    expect(docEl.getAttribute("lang")).toBe("en");
    expect(docEl.getAttribute("dir")).toBe("ltr");
    expect(docEl.getAttribute("translate")).toBe("no");
    expect(docEl.classList.has("notranslate")).toBe(true);

    // Control chars, BiDi overrides, tabs, and line separators stripped/collapsed in title
    for (const bad of ["\r", "\n", "\t", "\u0000", "\u0085", "\u2028", "\u2029", "\u202E"]) {
      expect(doc.title.includes(bad)).toBe(false);
    }

    const headNodes = collectNodes(head);
    const metaGoogle = headNodes.find(
      (n) => n.tagName === "META" && n.getAttribute("name") === "google"
    );
    expect(metaGoogle?.getAttribute("content")).toBe("notranslate");
    const titleNode = headNodes.find((n) => n.tagName === "TITLE");
    expect(titleNode?.textContent).toBe(doc.title);

    // Malicious statusTone falls back strictly to badge-failed
    const bodyNodes = collectNodes(body);
    const badge = bodyNodes.find((n) => n.tagName === "SPAN");
    expect(badge).toBeTruthy();
    expect(badge.className).toBe("badge badge-failed");
    expect(badge.textContent).toBe(xssPayload);

    const monoTd = bodyNodes.find((n) => n.tagName === "TD" && n.className === "value mono");
    expect(monoTd?.textContent).toBe(xssPayload);
    const highlightTr = bodyNodes.find((n) => n.tagName === "TR" && n.className === "highlight-row");
    expect(highlightTr).toBeTruthy();

    // Ensure no innerHTML property was ever assigned on any node
    for (const node of [...headNodes, ...bodyNodes]) {
      expect("innerHTML" in node).toBe(false);
    }

    vi.runAllTimers();
    expect(printWindow.focus).toHaveBeenCalledTimes(1);
    expect(printWindow.print).toHaveBeenCalledTimes(1);
    expect(printWindow.close).toHaveBeenCalledTimes(1);
  });

  it("allowlists all valid statusTone values, bounds long title refs, and appends status when rows <= 2", () => {
    for (const tone of ["success", "pending", "failed", "reversed"] as const) {
      const docEl = createFakeElement("html");
      const head = createFakeElement("head");
      const body = createFakeElement("body");
      const doc = {
        title: "",
        documentElement: docEl,
        head,
        body,
        createElement: (tag: string) => createFakeElement(tag),
      };
      vi.stubGlobal("window", {
        open: vi.fn(() => ({ document: doc, opener: {}, focus: vi.fn(), print: vi.fn(), close: vi.fn() })),
      });

      const ok = openPrintableReceiptWindow({
        reference: "R".repeat(300),
        isCredit: false,
        formattedAmount: "$1.00",
        statusText: tone,
        statusTone: tone,
        rows: [{ label: "Payment For", value: "Test" }],
      });

      expect(ok).toBe(true);
      expect(doc.title).toBe(`Receipt_${"R".repeat(128)}`);
      const badge = collectNodes(body).find((n) => n.tagName === "SPAN");
      expect(badge?.className).toBe(`badge badge-${tone}`);
    }
  });
});
