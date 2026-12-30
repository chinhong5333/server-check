// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loginMock } = vi.hoisted(() => ({ loginMock: vi.fn() }));

vi.mock("../../src/client/auth/AuthProvider", () => ({
  useAuth: () => ({
    status: "anonymous",
    login: loginMock
  })
}));

import { ApiError } from "../../src/client/api";
import { ToastProvider } from "../../src/client/components/ToastProvider";
import { LoginPage } from "../../src/client/pages/LoginPage";

describe("login submit feedback", () => {
  beforeEach(() => {
    loginMock.mockReset();
    loginMock.mockResolvedValue(undefined);
  });

  afterEach(cleanup);

  it("reports invalid and successful submissions with toasts", async () => {
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={["/login"]}>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/projects" element={<p>Projects collection</p>} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    );

    expect(screen.getByRole("heading", { level: 1, name: "Sign In" })).toBeInTheDocument();
    expect(screen.getByText("Internal Operations")).toBeInTheDocument();
    expect(screen.getByText("See The Cause, Not Just The Outage.")).toHaveClass("login-context__title");
    expect(screen.getByLabelText("Monitoring Coverage")).toBeInTheDocument();
    expect(screen.getByText("Resource Utilization")).toBeInTheDocument();
    expect(screen.getByText("Access is limited to authorized administrators.")).toBeInTheDocument();
    const rememberSession = screen.getByRole("checkbox", { name: /Remember My Session/i });
    expect(rememberSession).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Sign In" }));
    const notifications = screen.getByRole("region", { name: "Notifications" });
    expect(
      within(notifications).getByRole("alert")
    ).toHaveTextContent("Enter a valid email address and password.");
    fireEvent.click(within(notifications).getByRole("button", { name: "Dismiss Notification" }));
    expect(within(notifications).queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Email Address"), {
      target: { value: "operator@example.com" }
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "secret" }
    });
    fireEvent.click(rememberSession);
    fireEvent.click(screen.getByRole("button", { name: "Sign In" }));

    await waitFor(() =>
      expect(loginMock).toHaveBeenCalledWith("operator@example.com", "secret", true)
    );
    expect(await screen.findByText("Projects collection")).toBeInTheDocument();
    expect(within(notifications).getByRole("status")).toHaveTextContent("Signed in.");
  });

  it("asks for a two-factor code after a correct password and signs in with it", async () => {
    loginMock.mockRejectedValueOnce(new ApiError(401, "two_factor_required", "Enter the code from your authenticator app."))
      .mockRejectedValueOnce(new ApiError(401, "two_factor_invalid", "That code is incorrect or was already used. Enter a new code."));
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={["/login"]}>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/projects" element={<p>Projects collection</p>} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    );
    fireEvent.change(screen.getByLabelText("Email Address"), { target: { value: "operator@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign In" }));

    const code = await screen.findByLabelText("Authentication Code");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(code).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter the 6-digit code.");
    fireEvent.change(code, { target: { value: "123 456" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(code).toHaveValue(""));
    expect(loginMock).toHaveBeenLastCalledWith("operator@example.com", "secret", false, "123456");

    fireEvent.click(screen.getByRole("button", { name: "Use A Recovery Code" }));
    fireEvent.change(screen.getByLabelText("Recovery Code"), { target: { value: "abcd-efgh-2345-mnop" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    expect(await screen.findByText("Projects collection")).toBeInTheDocument();
    expect(loginMock).toHaveBeenLastCalledWith("operator@example.com", "secret", false, "ABCDEFGH2345MNOP");
  });
});
