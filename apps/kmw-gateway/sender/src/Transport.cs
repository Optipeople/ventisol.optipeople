using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Text;
using System.Web.Script.Serialization;

namespace OptipeopleKmw.Sender
{
    /// <summary>What the engine needs from the IoT Hub connection. IotHubClient in production, a fake in the tests.</summary>
    interface IIotTransport : IDisposable
    {
        bool Connected { get; }
        bool TokenNearExpiry { get; }
        DateTime LastTrafficUtc { get; }
        void Connect();
        /// <summary>Returns only when the hub acknowledged the message; throws otherwise.</summary>
        void Publish(string payload);
        void Ping();
        void Close();
    }

    static class RowResult
    {
        public const int Ok = 0, Retry = 1, Rejected = 2;
    }

    /// <summary>Upserts one row into an External API list. HttpRowPoster in production, a fake in the tests.</summary>
    interface IRowPoster
    {
        /// <summary>RowResult.Ok, .Retry (network, time-out, server or access problem) or .Rejected (OptiCloud says the row is wrong).</summary>
        int Post(string tableId, string body, out string error);
    }

    /// <summary>One reading of OptiCloud's clock. HttpServerClock in production, a fake in the tests.</summary>
    interface IServerClock
    {
        /// <summary>Server time minus PC time in seconds for one request; false when it could not be read.</summary>
        bool TryOffset(out double offsetSec, out string error);
    }

    /// <summary>
    /// HEAD (then GET) to the root of the ExternalBaseUrl host, no credentials; reads the HTTP Date header. The PC
    /// time is the middle of the request, and half a second is added to the Date (it is cut to whole seconds).
    /// </summary>
    sealed class HttpServerClock : IServerClock
    {
        readonly string _url;

        public HttpServerClock(string externalBaseUrl)
        {
            var u = new Uri(externalBaseUrl);
            _url = u.Scheme + "://" + u.Authority + "/";
        }

        public bool TryOffset(out double offsetSec, out string error)
        {
            offsetSec = 0;
            error = null;
            foreach (string method in new string[] { "HEAD", "GET" })
            {
                DateTime t0 = DateTime.UtcNow;
                string date = null;
                try
                {
                    var req = (HttpWebRequest)WebRequest.Create(_url);
                    req.Method = method;
                    req.Timeout = 10000;
                    req.ReadWriteTimeout = 10000;
                    req.AllowAutoRedirect = false;
                    using (var resp = (HttpWebResponse)req.GetResponse()) date = resp.Headers["Date"];
                }
                catch (WebException wex)
                {
                    var resp = wex.Response as HttpWebResponse;
                    if (resp != null) { date = resp.Headers["Date"]; resp.Close(); }
                    else error = wex.Message;
                }
                catch (Exception ex) { error = ex.Message; }
                DateTime t1 = DateTime.UtcNow;
                DateTime server;
                if (!string.IsNullOrEmpty(date) && DateTime.TryParse(date, System.Globalization.CultureInfo.InvariantCulture,
                        System.Globalization.DateTimeStyles.AdjustToUniversal | System.Globalization.DateTimeStyles.AssumeUniversal, out server))
                {
                    DateTime pc = t0.AddTicks((t1 - t0).Ticks / 2);
                    offsetSec = (server.AddMilliseconds(500) - pc).TotalSeconds;
                    return true;
                }
                if (error == null) error = "no Date header";
            }
            return false;
        }
    }

    /// <summary>
    /// POST {ExternalBaseUrl}/MasterData/ExternalCreateOrUpdateRow/{tableId} with "Authorization: Opti &lt;code&gt;".
    /// Upsert by the list's key column, so repeating a row is harmless (proven on the Schirmer list).
    /// </summary>
    sealed class HttpRowPoster : IRowPoster
    {
        readonly string _baseUrl, _accessCode;

        public HttpRowPoster(string baseUrl, string accessCode)
        {
            _baseUrl = baseUrl.TrimEnd('/');
            _accessCode = accessCode;
        }

        public int Post(string tableId, string body, out string error)
        {
            error = null;
            int status = 0;
            string text = "";
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(_baseUrl + "/MasterData/ExternalCreateOrUpdateRow/" + tableId);
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Headers["Authorization"] = "Opti " + _accessCode;
                req.Timeout = 15000;
                req.ReadWriteTimeout = 15000;
                req.AllowAutoRedirect = false;
                byte[] bytes = Io.Utf8.GetBytes(body);
                req.ContentLength = bytes.Length;
                using (Stream s = req.GetRequestStream()) s.Write(bytes, 0, bytes.Length);
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    status = (int)resp.StatusCode;
                    using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8)) text = sr.ReadToEnd();
                }
            }
            catch (WebException wex)
            {
                var resp = wex.Response as HttpWebResponse;
                if (resp == null) { error = "network: " + wex.Message; return RowResult.Retry; }
                status = (int)resp.StatusCode;
                try { using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8)) text = sr.ReadToEnd(); } catch (Exception) { }
                resp.Close();
            }
            catch (Exception ex)
            {
                error = "network: " + ex.Message;
                return RowResult.Retry;
            }
            return Classify(status, text, out error);
        }

        /// <summary>HTTP status + body to a result (separate so the tests can check it without a network).</summary>
        public static int Classify(int status, string text, out string error)
        {
            error = null;
            if (text == null) text = "";
            if (text.Length > 300) text = text.Substring(0, 300);
            if (status >= 200 && status < 300)
            {
                // HTTP 200 with a non-empty "errors" list is still a failure.
                try
                {
                    var d = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(text);
                    object errs;
                    if (d != null && d.TryGetValue("errors", out errs) && errs is ICollection && ((ICollection)errs).Count > 0)
                    {
                        error = "refused: " + text;
                        return RowResult.Rejected;
                    }
                }
                catch (Exception) { }
                return RowResult.Ok;
            }
            error = "HTTP " + status + " " + text;
            if (status == 401 || status == 403 || status == 404 || status == 408 || status == 429 || status >= 500) return RowResult.Retry;
            return RowResult.Rejected;
        }
    }
}
