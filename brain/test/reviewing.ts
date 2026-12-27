type Wire = (frame: Record<string, unknown>) => Promise<any>;

export function reviewing(wire: Wire) {
  return async (frame: Record<string, unknown>) => {
    const { compose, replies } = frame as any;
    if (frame.type === "mail.send" && compose?.thread && !compose.forward) {
      const shown = await wire({ id: crypto.randomUUID(), type: "mail.review", compose, ...(compose.draft_files && { draftHeaders: true }) });
      if (!shown?.review) return shown;
      return wire({ ...frame, type: "mail.submit", ticket: shown.review.ticket });
    }
    if (frame.type === "feed.send" && replies?.some((one: any) => one.item.startsWith("gmail:"))) {
      const approved = [];
      for (const reply of replies) {
        if (!/^gmail:[0-9a-f]{64}:/.test(reply.item)) {
          approved.push(reply);
          continue;
        }
        const shown = await wire({ id: crypto.randomUUID(), type: "feed.review", reply });
        if (!shown?.review) return shown;
        approved.push({ ...reply, ticket: shown.review.ticket });
      }
      return wire({ ...frame, type: "feed.submit", replies: approved });
    }
    return wire(frame);
  };
}
