namespace Ventisol.Station.Core.Cloud;

// Why the portal could not be read. NoPortal: its address is not set up (not an address).
// NotConnected: OptiCloud is not set up or not connected yet, so there is no token to send.
// Unauthorized: the portal (or OptiCloud's login) turned the token down. Unavailable: no answer, or
// the portal is down (503, also when it can't reach OptiCloud). Rejected: the portal turned the
// request itself down (400 and the like). BadAnswer: an answer that is not what was asked for.
public enum PortalError { NoPortal, NotConnected, Unauthorized, Unavailable, Rejected, BadAnswer }

// The portal's answer read as T, or why not.
public sealed record PortalResult<T>(T? Data, PortalError? Error) where T : class
{
    public static PortalResult<T> Failed(PortalError error) => new(null, error);
}

// The OptiPeople portal's station API (apps/web, api/station/...), read with the station's OptiCloud
// token: the portal checks it against OptiCloud. The token is OptiCloudClient's own, renewed as it
// renews it for OptiCloud (GetWithTokenAsync). Never throws for a failure it can name: a widget keeps
// what it had and says why.
public static class PortalClient
{
    public static bool IsSetUp(string? portalBaseUrl) => SetupRules.ApiUrlProblem(portalBaseUrl) is null;

    // pathAndQuery is relative to the portal: "api/station/week-progress?uge=2026-51".
    public static Uri Url(string portalBaseUrl, string pathAndQuery) =>
        new($"{portalBaseUrl.Trim().TrimEnd('/')}/{pathAndQuery.TrimStart('/')}");

    // A GET; parse turns the 2xx answer's text into T (null: not such an answer).
    public static async Task<PortalResult<T>> GetAsync<T>(OptiCloudClient? client, string? portalBaseUrl, string pathAndQuery,
        Func<string, T?> parse, CancellationToken ct = default) where T : class
    {
        if (!IsSetUp(portalBaseUrl)) return PortalResult<T>.Failed(PortalError.NoPortal);
        if (client is null) return PortalResult<T>.Failed(PortalError.NotConnected);
        int status;
        string text;
        try { (status, text) = await client.GetWithTokenAsync(Url(portalBaseUrl!, pathAndQuery), ct); }
        catch (OptiCloudException x) { return PortalResult<T>.Failed(x.IsAuth ? PortalError.Unauthorized : PortalError.Unavailable); }
        if (status is 401 or 403) return PortalResult<T>.Failed(PortalError.Unauthorized);
        if (status is >= 200 and < 300) return parse(text) is { } data ? new(data, null) : PortalResult<T>.Failed(PortalError.BadAnswer);
        return PortalResult<T>.Failed(OptiCloudException.IsRejectedStatus(status) ? PortalError.Rejected : PortalError.Unavailable);
    }

    // The week's orders and how far each is ("Ugens produktion").
    public static Task<PortalResult<WeekProgress>> WeekProgressAsync(OptiCloudClient? client, string? portalBaseUrl, int year, int week, CancellationToken ct = default) =>
        GetAsync(client, portalBaseUrl, $"api/station/week-progress?uge={WeekProgress.Query(year, week)}", WeekProgress.Parse, ct);
}
