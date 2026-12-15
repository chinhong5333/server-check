// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../../src/client/auth/AuthProvider", () => ({
  useAuth: () => ({ status: "authenticated", user: { id: "u1", email: "member@example.test", role: "sub_admin", permissions: ["view_projects"], must_change_password: true }, restore: vi.fn(), logout: vi.fn() })
}));
import { App } from "../../src/client/App";
import { ToastProvider } from "../../src/client/components/ToastProvider";

afterEach(cleanup);

describe("required password change screen", () => {
  it("shows only the password form, without the app shell or a way back to projects", () => {
    render(<ToastProvider><MemoryRouter initialEntries={["/projects"]}><App /></MemoryRouter></ToastProvider>);
    expect(screen.getByRole("heading", { level: 1, name: "Change Password" })).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("Password Change Required");
    expect(screen.getByRole("button", { name: "Sign Out" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Back To Projects/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
  });
});
