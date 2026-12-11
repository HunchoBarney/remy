export class FormReadGrant {
  private active?: { tab: string; token: string; deadline: number };
  private candidate?: object;
  private revoked = false;

  revoke() {
    this.revoked = true;
    this.active = undefined;
    this.candidate = undefined;
  }

  issue(tab: string, token: string, deadline: number) {
    if (this.revoked) return;
    this.active = { tab, token, deadline };
    this.candidate = undefined;
  }

  tokenFor(tab: string, now: number) {
    const active = this.active;
    return active && active.tab === tab && now <= active.deadline && !this.candidate ? active.token : undefined;
  }

  accept(tab: string, token: string, now: number, value: object) {
    if (this.tokenFor(tab, now) !== token || !token) return false;
    this.candidate = value;
    return true;
  }

  take(confirmed: boolean, now: number) {
    const result = confirmed && this.active && now <= this.active.deadline ? this.candidate : undefined;
    this.active = undefined;
    this.candidate = undefined;
    return result;
  }
}
