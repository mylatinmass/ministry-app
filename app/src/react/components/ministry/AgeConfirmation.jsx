import * as React from "react"

export default function AgeConfirmation({ approved = false }) {
  return (
    <label className="mt-4 flex items-start gap-3 text-sm text-gray-700">
      <input type="checkbox" name="ageConfirmed" required defaultChecked={false}
        className="mt-0.5 size-5 shrink-0 accent-orange-500" />
      <span>
        <strong>{approved
          ? "I am under 18 and have prior approval to create this account."
          : "I am 18 years of age or older."}</strong> (required)
        {!approved && <span className="mt-1 block text-gray-600">
          Under 18? Ask a parent or guardian to add you as a child on their account, or contact a ministry administrator for prior approval.
        </span>}
      </span>
    </label>
  )
}
