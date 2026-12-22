
test("an eager tool the file names the former way is still the one mounted under the new spelling", () => {
  assert.deepEqual(respelled(["list_issues_mcp_tracker", "get_issue_mcp_tracker"], ["ListIssues_mcp_tracker", "get_issue_mcp_tracker", "CreateIssue_mcp_tracker"], ["get_issue_mcp_tracker"]), ["ListIssues_mcp_tracker"]);
});
