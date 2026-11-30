"""仅投影受理时冻结的短剧资源 ID，供工作台恢复本人任务。"""


def scope_out(task) -> dict[str, int] | None:
    payload = task.input if isinstance(task.input, dict) else {}
    request = payload.get("request")
    if not isinstance(request, dict) or request.get("project_id") != task.project_id:
        return None
    series, episode, canvas_id = request.get("series_id"), request.get("episode_id"), request.get("canvas_id")
    if type(series) is not int or not 0 < series <= 2**63 - 1:
        return None
    result = {"series_id": series}
    if episode is not None:
        if type(episode) is not int or not 0 < episode <= 2**63 - 1:
            return None
        result["episode_id"] = episode
    if canvas_id is not None:
        if type(canvas_id) is not int or not 0 < canvas_id <= 2**63 - 1:
            return None
        result["canvas_id"] = canvas_id
    return result
