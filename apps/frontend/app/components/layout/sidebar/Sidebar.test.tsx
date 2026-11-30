import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CurrentUser } from "@/types";
import { UserRole, UserStatus } from "@/types/enums";

import { Sidebar } from "./Sidebar";

const navigation = vi.hoisted(() => ({ pathname: "/timesheet" }));

vi.mock("next/navigation", () => ({
  usePathname: () => navigation.pathname,
}));

// The account menu has its own data; these tests are about the phone menu.
vi.mock("./UserMenu", () => ({ UserMenu: () => null }));

vi.mock("@/hooks/auth/useOnboarding", () => ({
  useOwnerSetupState: () => ({ data: undefined }),
}));

vi.mock("@/hooks/useNotifications", () => ({
  useNotifications: () => ({ data: undefined }),
}));

const employee: CurrentUser = {
  id: "user-1",
  companyId: "company-1",
  role: UserRole.EMPLOYEE,
  status: UserStatus.ACTIVE,
  firstName: "John",
  lastName: "Doe",
  email: "john@example.com",
  googleLinked: false,
  hasPassword: true,
  lastWorkingDay: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  tracksOwnTime: true,
  demoExpiresAt: null,
};

// jsdom has no matchMedia; this one lets a test widen the screen.
const viewport = vi.hoisted(() => ({
  listeners: new Set<(event: MediaQueryListEvent) => void>(),
}));

vi.stubGlobal("matchMedia", (query: string) => ({
  matches: false,
  media: query,
  addEventListener: (
    _type: string,
    listener: (event: MediaQueryListEvent) => void,
  ) => viewport.listeners.add(listener),
  removeEventListener: (
    _type: string,
    listener: (event: MediaQueryListEvent) => void,
  ) => viewport.listeners.delete(listener),
}));

const widenToDesktop = () =>
  act(() =>
    viewport.listeners.forEach((listener) =>
      listener({ matches: true } as MediaQueryListEvent),
    ),
  );

const openMenu = async () => {
  await userEvent.click(screen.getByRole("button", { name: "Open menu" }));

  return screen.findByRole("dialog", { name: "Menu" });
};

describe("Sidebar phone menu", () => {
  beforeEach(() => {
    navigation.pathname = "/timesheet";
  });

  it("names the current page beside the logo", () => {
    navigation.pathname = "/settings";
    render(<Sidebar user={employee} />);

    expect(
      within(screen.getByRole("banner")).getByText("Settings"),
    ).toBeVisible();
  });

  it("closes on Escape and returns focus to the menu button", async () => {
    render(<Sidebar user={employee} />);

    await openMenu();
    await userEvent.keyboard("{Escape}");

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: "Open menu" })).toHaveFocus();
  });

  it("closes once the page changes, whatever started the navigation", async () => {
    const { rerender } = render(<Sidebar user={employee} />);

    await openMenu();
    navigation.pathname = "/settings";
    rerender(<Sidebar user={employee} />);

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });

  it("closes when the screen grows to desktop width", async () => {
    render(<Sidebar user={employee} />);

    await openMenu();
    widenToDesktop();

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });
});
