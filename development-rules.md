# Standing development rules

1. Inspect the existing code first. Reuse the implementation that fits or extend the closest one to meet the requirement. Before adding new code, identify what you checked and why reuse or extension cannot meet the requirement.
2. Run search, filtering and pagination on the backend. Reuse or extend the backend query so it searches and filters the full result set before selecting a page. The frontend sends the search terms, filters and page or cursor to the backend and renders the returned results. Never search, filter or paginate a downloaded collection on the frontend.
3. Never use raw native HTML elements directly in application UI code. Compose or extend the project's shared UI components or design system. If a required interaction cannot be built from those components, identify the missing capability in the plan or worker report.
