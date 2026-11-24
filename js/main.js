"use strict";

// Global Level Variables
var userSettings = {};

var VIEWER_VERSION = getManifestVersion(); // Current version

// these values set the initial dimensions of a secondary window
// which always opens at the centre of the user's screen
const NEW_WINDOW_WIDTH  = 1000;
const NEW_WINDOW_HEIGHT  = 760;

// these values set the minimum resize dimensions of a secondary window
// minimum resize dimensions of the initial window are set in package.json
const INNER_BOUNDS_WIDTH  = 740;
const INNER_BOUNDS_HEIGHT = 480;

const INITIAL_APP_PAGE = "index.html";

function BlackboxLogViewer() {
    function supportsRequiredAPIs() {
        return window.File && window.FileReader && window.FileList && Modernizr.canvas;
    }

    if (!supportsRequiredAPIs()) {
        alert("Your browser does not support the APIs required for reading log files.");
    }

    const GRAPH_ZOOM_LEVEL = [
            1,
            2.5,
            5,
            10,
            25,
            50,
            100,
            250,
            500,
            1000,
    ];

    const
        GRAPH_MIN_ZOOM = 0,
        GRAPH_MAX_ZOOM = GRAPH_ZOOM_LEVEL.length - 1,
        GRAPH_DEFAULT_ZOOM = 4;

    var
        GRAPH_STATE_PAUSED = 0,
        GRAPH_STATE_PLAY = 1,
        SMALL_JUMP_TIME = 100 * 1000,
        PLAYBACK_MIN_RATE = 10,
        PLAYBACK_MAX_RATE = 300,
        PLAYBACK_DEFAULT_RATE = 100,
        PLAYBACK_RATE_STEP = 5;

    var
        graphState = GRAPH_STATE_PAUSED,
        currentBlackboxTime = 0,
        lastRenderTime = false,
        flightLog, flightLogDataArray,
        graph = null,
        latestVersion,

        prefs = new PrefStorage(),

        configuration = null,                                                          // is their an associated dump file ?
        configurationDefaults = new ConfigurationDefaults(prefs),  // configuration defaults

        // User's video render config:
        videoConfig = {},

        // JSON graph configuration:
        graphConfig = null,


        offsetCache = [], // Storage for the offset cache (last 20 files)
        currentOffsetCache = {log:null, index:null, video:null, offset:null},

        // JSON array of graph configurations for New Workspaces feature
        lastGraphConfig = null,     // Undo feature - go back to last configuration.
        workspaceGraphConfigs = [], // Workspaces
        activeWorkspace = 1,        // Active Workspace
        bookmarkTimes        = [],                // Empty array for bookmarks (times)

        // Graph configuration which is currently in use, customised based on the current flight log from graphConfig
        activeGraphConfig = new GraphConfig(),

        graphLegend = null,
        workspaceSelection = null,
        fieldPresenter = FlightLogFieldPresenter,

        hasVideo = false, hasLog = false, hasMarker = false, // add measure feature
        hasTable = true, hasAnalyser, hasAnalyserFullscreen,
        hasStepResponse, hasStepResponseFullscreen,
        hasAnalyserSticks = false, viewVideo = true, hasTableOverlay = false, hadTable,
        hasConfig = false, hasConfigOverlay = false,

        isFullscreen = false, // New fullscreen feature (to hide table)

        video = $(".log-graph video")[0],
        canvas = $("#graphCanvas")[0],
        analyserCanvas = $("#analyserCanvas")[0],
        stepResponseCanvas = $("#stepResponseCanvas")[0],
        stickCanvas = $("#stickCanvas")[0],
        craftWrapper = $("#craftWrapper")[0],
        statusBar = $('#status-bar'),
        html = $('html'),


        videoURL = false,
        videoOffset = 0.0,

        videoExportInTime = false,
        videoExportOutTime = false,

        markerTime = 0, // New marker time

        graphRendersCount = 0,

        seekBarCanvas = $(".log-seek-bar canvas")[0],
        seekBar = new SeekBar(seekBarCanvas),

        seekBarRepaintRateLimited = $.throttle(200, $.proxy(seekBar.repaint, seekBar)),

        updateValuesChartRateLimited,

        animationFrameIsQueued = false,

        playbackRate = PLAYBACK_DEFAULT_RATE,

        graphZoom = GRAPH_DEFAULT_ZOOM,
        lastGraphZoom = GRAPH_DEFAULT_ZOOM; // QuickZoom function.

        function createNewBlackboxWindow(fileToOpen) {

            // A plain browser tab has no native windows or OS file associations, so
            // "open in new window" just opens another tab of the app.
            if (!window.isNWjs()) {
                window.open(INITIAL_APP_PAGE, '_blank');
                return;
            }

            const gui = require('nw.gui');
            gui.Window.open(INITIAL_APP_PAGE,
            {
                'width'  : NEW_WINDOW_WIDTH,
                'height' : NEW_WINDOW_HEIGHT,
                'min_width'  : INNER_BOUNDS_WIDTH,
                'min_height' : INNER_BOUNDS_HEIGHT,
            },
            function (createdWindow) {
                if (fileToOpen !== undefined) {
                    createdWindow.window.argv = fileToOpen;
                }
            });

        }

    // Widen the window (up to the screen width) so every toolbar group is visible.
    // Toolbar groups appear/expand at CSS breakpoints, so re-check a few times after resizing.
    function fitWindowToToolbar(attemptsLeft = 3) {
        let win;
        try {
            win = require('nw.gui').Window.get();
        } catch (e) {
            return; // not running under NW.js
        }
        if (win.isFullscreen) {
            return;
        }

        const toolbar = $(".video-top-controls");
        let contentRight = 0;
        toolbar.children("li:visible").each(function() {
            contentRight = Math.max(contentRight, this.getBoundingClientRect().right);
        });
        // Mirror the toolbar's left padding on the right-hand side
        const neededWidth = Math.ceil(contentRight + parseFloat(toolbar.css("padding-left")));
        const shortfall = neededWidth - window.innerWidth;

        const screenLeft = screen.availLeft || 0;
        const screenWidth = screen.availWidth;
        if (shortfall <= 0 || win.width >= screenWidth) {
            return;
        }

        const newWidth = Math.min(win.width + shortfall, screenWidth);
        const newX = Math.max(screenLeft, Math.min(win.x, screenLeft + screenWidth - newWidth));
        win.moveTo(newX, win.y);
        win.resizeTo(newWidth, win.height);

        if (attemptsLeft > 1) {
            setTimeout(() => fitWindowToToolbar(attemptsLeft - 1), 250);
        }
    }

    function blackboxTimeFromVideoTime() {
        return (video.currentTime - videoOffset) * 1000000 + flightLog.getMinTime();
    }

    function syncLogToVideo() {
        if (hasLog) {
            currentBlackboxTime = blackboxTimeFromVideoTime();
        }
    }

    function setVideoOffset(offset, withRefresh) { // optionally prevent the graph refresh until later
        videoOffset = offset;

        /*
         * Round to 2 dec places for display and put a plus at the start for positive values to emphasize the fact it's
         * an offset
         */
        $(".video-offset").val((videoOffset >= 0 ? "+" : "") + (videoOffset.toFixed(3) != videoOffset ? videoOffset.toFixed(3) : videoOffset));

        if (withRefresh) invalidateGraph();
    }

    function isInteger(value) {
        return (value | 0) == value || Math.trunc(value) == value;
    }

    function atMost2DecPlaces(value) {
        if (isInteger(value))
            return value; //it's an integer already

        if (value === null)
            return "(absent)";

        return value.toFixed(2);
    }

    function updateValuesChart() {
        var
            table = $(".log-field-values table"),
            i,
            frame = flightLog.getSmoothedFrameAtTime(currentBlackboxTime),
            fieldNames = flightLog.getMainFieldNames();

        $("tr:not(:first)", table).remove();

        if (frame) {

            var currentFlightMode = frame[flightLog.getMainFieldIndexByName("flightModeFlags")];

            if(hasTable || hasTableOverlay) { // Only redraw the table if it is enabled

                var
                    rows = [],
                    rowCount = Math.ceil(fieldNames.length / 2);

                for (i = 0; i < rowCount; i++) {
                    var
                        row =
                            "<tr>" +
                            '<td>' + fieldPresenter.fieldNameToFriendly(fieldNames[i], flightLog.getSysConfig().debug_mode) + '</td>' +
                            '<td class="raw-value">' + atMost2DecPlaces(frame[i]) + '</td>' +
                            '<td>' + fieldPresenter.decodeFieldToFriendly(flightLog, fieldNames[i], frame[i], currentFlightMode) + "</td>",

                        secondColumn = i + rowCount;

                    if (secondColumn < fieldNames.length) {
                        row +=
                            '<td>' + fieldPresenter.fieldNameToFriendly(fieldNames[secondColumn], flightLog.getSysConfig().debug_mode) + '</td>' +
                            '<td>' + atMost2DecPlaces(frame[secondColumn]) + '</td>' +
                            '<td>' + fieldPresenter.decodeFieldToFriendly(flightLog, fieldNames[secondColumn], frame[secondColumn], currentFlightMode) + '</td>';
                    }

                    row += "</tr>";

                    rows.push(row);
                }

                table.append(rows.join(""));

            }

            // Update flight mode flags on status bar
            $(".flight-mode", statusBar).text(
                            fieldPresenter.decodeFieldToFriendly(null, 'flightModeFlags', currentFlightMode, null)
                    );

            // update time field on status bar
            $(".graph-time").val(formatTime((currentBlackboxTime-flightLog.getMinTime())/1000, true));
            if(hasMarker) {
                $(".marker-offset", statusBar).text('Marker Offset ' + formatTime((currentBlackboxTime-markerTime)/1000, true) + ' (' + (1000000/(currentBlackboxTime-markerTime)).toFixed(0) + "Hz)");
            }

            // Update the Legend Values
            if(graphLegend) graphLegend.updateValues(flightLog, frame);

        }
    }

    updateValuesChartRateLimited = $.throttle(250, updateValuesChart);

    function animationLoop() {
        var
            now = Date.now();

        if (!graph) {
            animationFrameIsQueued = false;
            return;
        }

        if (hasVideo) {
            currentBlackboxTime = blackboxTimeFromVideoTime();
        } else if (graphState == GRAPH_STATE_PLAY) {
            var
                delta;

            if (lastRenderTime === false) {
                delta = 0;
            } else {
                delta = Math.floor((now - lastRenderTime) * 1000 * playbackRate / 100);
            }

            currentBlackboxTime += delta;

            if (currentBlackboxTime > flightLog.getMaxTime()) {
                currentBlackboxTime = flightLog.getMaxTime();
                setGraphState(GRAPH_STATE_PAUSED);
            }
        }

        graph.render(currentBlackboxTime);
        graphRendersCount++;

        seekBar.setCurrentTime(currentBlackboxTime);
        seekBar.setWindow(graph.getWindowWidthTime());

        updateValuesChartRateLimited();

        if (graphState == GRAPH_STATE_PLAY) {
            lastRenderTime = now;

            seekBarRepaintRateLimited();

            animationFrameIsQueued = true;
            requestAnimationFrame(animationLoop);
        } else {
            seekBar.repaint();

            animationFrameIsQueued = false;
        }
    }

    function invalidateGraph() {
        if (!animationFrameIsQueued) {
            animationFrameIsQueued = true;
            requestAnimationFrame(animationLoop);
        }
    }

    function updateCanvasSize() {
        var
            width = $(canvas).width(),
            height = $(canvas).height();

        if (graph) {
            graph.resize(width, height);
            seekBar.resize(canvas.offsetWidth, 50);

            invalidateGraph();
        }
    }

    function renderLogFileInfo(file) {
        $(".log-filename").text(file.name);

        var
            logIndexContainer = $(".log-index"),
            logIndexPicker,
            logCount = flightLog.getLogCount(),
            index;

        logIndexContainer.empty();

        if (logCount > 1) {
            logIndexPicker = $('<select class="log-index form-control no-wheel">');

            logIndexPicker.change(function() {
                selectLog(parseInt($(this).val(), 10));
                if(graph) {
                    (hasAnalyserFullscreen)?html.addClass("has-analyser-fullscreen"):html.removeClass("has-analyser-fullscreen");
                    graph.setAnalyser(hasAnalyserFullscreen);
                }
            });
        }

        for (index = 0; index < logCount; index++) {
            var
                logLabel,
                option, holder,
                error;

            error = flightLog.getLogError(index);

            if (error) {
                logLabel = error;
            } else {
                logLabel = formatTime(flightLog.getMinTime(index) / 1000, false)
                    + " - " + formatTime(flightLog.getMaxTime(index) / 1000 , false)
                    + " [" + formatTime(Math.ceil((flightLog.getMaxTime(index) - flightLog.getMinTime(index)) / 1000), false) + "]";
            }

            if (logCount > 1) {
                option = $("<option></option>");

                option.text((index + 1) + "/" + (flightLog.getLogCount()) + ": " + logLabel);
                option.attr("value", index);

                if (error)
                    option.attr("disabled", "disabled");

                logIndexPicker.append(option);
            } else {
                holder = $('<div class="form-control-static no-wheel"></div>');

                holder.text(logLabel);
                logIndexContainer.append(holder);
            }
        }

        if (logCount > 1) {
            logIndexPicker.val(0);
            logIndexContainer.append(logIndexPicker);
        }
    }

    /**
     * Update the metadata displays to show information about the currently selected log index.
     */
    function renderSelectedLogInfo() {
        var sysConfig = flightLog.getSysConfig();

        const logdate = sysConfig['Log start datetime'];
        if (logdate && logdate.startsWith('20')) {
            $(".log-date").text(logdate);
        } else {
            $(".log-date").empty();
        }

        $(".log-index").val(flightLog.getLogIndex());

        if (flightLog.getNumCellsEstimate()) {
            $(".log-cells").text(flightLog.getNumCellsEstimate() + "S (" + Number(flightLog.getReferenceVoltageMillivolts() / 1000).toFixed(2) + "V)");
            $(".log-cells-header,.log-cells").css('display', 'block');
        } else {
            $(".log-cells-header,.log-cells").css('display', 'none');
        }

        /**
        Removed as cant see a reason to display this information

        if (flightLog.getSysConfig().deviceUID != null) {
            $(".log-device-uid").text(flightLog.getSysConfig().deviceUID);
            $(".log-device-uid-header,.log-device-uid").css('display', 'block');
        } else {
           $(".log-device-uid-header,.log-device-uid").css('display', 'none');
        }
        **/

        // Add log version information to status bar
        $('.version', statusBar).text( ((sysConfig['Craft name']!=null)?(sysConfig['Craft name'] + ' : '):'') +
                                        ((sysConfig['Firmware revision']!=null)?(sysConfig['Firmware revision']):''));
        $('.looptime', statusBar).text( stringLoopTime(sysConfig.looptime, sysConfig.pid_process_denom, sysConfig.unsynced_fast_pwm, sysConfig.motor_pwm_rate));
        $('.lograte', statusBar).text( ((sysConfig['frameIntervalPDenom']!=null && sysConfig['frameIntervalPNum']!=null)?( 'Sample Rate : ' + sysConfig['frameIntervalPNum'] +'/' + sysConfig['frameIntervalPDenom']):''));

        seekBar.setTimeRange(flightLog.getMinTime(), flightLog.getMaxTime(), currentBlackboxTime);
        seekBar.setActivityRange(flightLog.getSysConfig().collectiveRange[0], flightLog.getSysConfig().collectiveRange[1]);

        var
            activity = flightLog.getActivitySummary();

        seekBar.setActivity(activity.times, activity.collective, activity.hasEvent, activity.pidProfile);

        seekBar.repaint();
    }

    function setGraphState(newState) {
        graphState = newState;
        var btnLogPlayPause = $(".log-play-pause");

        lastRenderTime = false;

        switch (newState) {
            case GRAPH_STATE_PLAY:
                if (hasVideo) {
                    video.play();
                }
                $("span", btnLogPlayPause).attr('class', 'glyphicon glyphicon-pause');
            break;
            case GRAPH_STATE_PAUSED:
                if (hasVideo) {
                    video.pause();
                }
                $("span", btnLogPlayPause).attr('class', 'glyphicon glyphicon-play');
            break;
        }

        invalidateGraph();
    }

    function setCurrentBlackboxTime(newTime) {
        if (hasVideo) {
            video.currentTime = (newTime - flightLog.getMinTime()) / 1000000 + videoOffset;

            syncLogToVideo();
        } else {
            currentBlackboxTime = newTime;
        }

        invalidateGraph();
    }

    function setVideoTime(newTime) {
        video.currentTime = newTime;

        syncLogToVideo();
    }

    function setVideoInTime(inTime) {
        videoExportInTime = inTime;

        if (seekBar) {
            seekBar.setInTime(videoExportInTime);
        }

        if (graph) {
            graph.setInTime(videoExportInTime);
            invalidateGraph();
        }
    }

    function setVideoOutTime(outTime) {
        videoExportOutTime = outTime;

        if (seekBar) {
            seekBar.setOutTime(videoExportOutTime);
        }

        if (graph) {
            graph.setOutTime(videoExportOutTime);
            invalidateGraph();
        }
    }

    // Turns an auto-trim select value ("arm:armed", "gov:ACTIVE", "air:1") into a matcher for log events
    function parseAutoTrimEventSpec(value) {
        if (!value) {
            return null;
        }

        var parts = value.split(':');

        switch (parts[0]) {
            case 'arm':
                return {armed: parts[1] === 'armed'};
            case 'gov':
                return {govState: normalizeAutoTrimGovState(parts[1])};
            case 'air':
                return {airborneState: parseInt(parts[1], 10)};
            default:
                return null;
        }
    }

    function autoTrimEventMatchesSpec(event, spec) {
        if (spec.armed !== undefined) {
            return event.event === (spec.armed ? FlightLogEvent.SYNC_BEEP : FlightLogEvent.DISARM);
        }
        if (spec.govState !== undefined) {
            // Compare by name using the open log's own state list, as the indices differ between firmware versions
            return event.event === FlightLogEvent.GOVERNOR_STATE &&
                normalizeAutoTrimGovState(FLIGHT_LOG_GOVSTATES[event.data.govState]) === spec.govState;
        }
        if (spec.airborneState !== undefined) {
            return event.event === FlightLogEvent.AIRBORNE_STATE && event.data.airborneState === spec.airborneState;
        }
        return false;
    }

    // How much of the log to fetch at a time while scanning for auto-trim events
    var AUTO_TRIM_SCAN_WINDOW = 30 * 1000000; // 30s

    // Finds the raw times of the first event matching startSpec, and the first event matching stopSpec strictly
    // after it (or the first anywhere if there's no start event). Scans the log a window at a time and stops as soon
    // as both are found, rather than parsing the whole log up front.
    function findAutoTrimEventTimes(startSpec, stopSpec) {
        var
            minTime = flightLog.getMinTime(),
            maxTime = flightLog.getMaxTime(),
            startTime = null,
            firstStopTime = null,       // first stop event anywhere, used when there's no start event
            stopAfterStartTime = null,  // first stop event strictly after startTime
            scannedUpTo = -Infinity;

        function done() {
            return (!startSpec || startTime != null) &&
                (!stopSpec || (startSpec ? stopAfterStartTime != null : firstStopTime != null));
        }

        for (var windowStart = minTime; windowStart <= maxTime && !done(); windowStart += AUTO_TRIM_SCAN_WINDOW) {
            // Consecutive windows share their boundary chunk, which also fills in the times of events at the end of
            // the previous window, so only look at events past the ones already scanned.
            var
                chunks = flightLog.getChunksInTimeRange(windowStart, Math.min(windowStart + AUTO_TRIM_SCAN_WINDOW, maxTime)),
                windowMaxTime = scannedUpTo;

            for (var i = 0; i < chunks.length && !done(); i++) {
                var events = chunks[i].events;

                for (var j = 0; j < events.length; j++) {
                    var event = events[j];

                    if (event.time == null || event.time <= scannedUpTo) {
                        continue;
                    }
                    windowMaxTime = Math.max(windowMaxTime, event.time);

                    if (stopSpec && firstStopTime == null && autoTrimEventMatchesSpec(event, stopSpec)) {
                        firstStopTime = event.time;
                    }
                    if (startSpec && startTime == null) {
                        if (autoTrimEventMatchesSpec(event, startSpec)) {
                            startTime = event.time;
                        }
                    } else if (stopSpec && startTime != null && stopAfterStartTime == null &&
                            event.time > startTime && autoTrimEventMatchesSpec(event, stopSpec)) {
                        stopAfterStartTime = event.time;
                    }
                }
            }

            scannedUpTo = windowMaxTime;
        }

        return {
            start : startTime,
            stop  : (startSpec && startTime != null) ? stopAfterStartTime : firstStopTime,
        };
    }

    // Automatically sets the In/Out (trim) points from the events configured in User Settings, just like the I/O keys
    // Returns the trimmed-in start time it applied, or false if auto trim didn't move the start point
    function applyAutoTrim() {
        if (!flightLog || !userSettings.autoTrim) {
            return false;
        }

        var startSpec = parseAutoTrimEventSpec(userSettings.autoTrimStart);
        var stopSpec = parseAutoTrimEventSpec(userSettings.autoTrimStop);

        if (!startSpec && !stopSpec) {
            return false;
        }

        var offsetMicros = (userSettings.autoTrimOffset || 0) * 1000000;

        var rawTimes = findAutoTrimEventTimes(startSpec, stopSpec);
        var rawStartTime = rawTimes.start;
        var rawStopTime = rawTimes.stop;

        var startTime = rawStartTime == null ? false : Math.min(rawStartTime + offsetMicros, flightLog.getMaxTime());
        var stopTime = rawStopTime == null ? false : Math.max(rawStopTime - offsetMicros, flightLog.getMinTime());

        if (startTime !== false && stopTime !== false && startTime >= stopTime) {
            // Offset padding has consumed the whole region between the events; leave the trim points untouched.
            return false;
        }

        setVideoInTime(startTime);
        setVideoOutTime(stopTime);

        return startTime;
    }

    function setPlaybackRate(rate, updateUi) {
        if (rate >= PLAYBACK_MIN_RATE && rate <= PLAYBACK_MAX_RATE) {
              playbackRate = rate;

              if (video) {
                  video.playbackRate = rate / 100;
              }
        }

        if (updateUi) {
            $(".playback-rate-control").val(playbackRate);
        }

        $(".playback-rate-control .noUi-handle").text(playbackRate + '%');
    }

    function setGraphZoomLevel(zoom, updateUi) {
        if (zoom == null)
            zoom = lastGraphZoom;
        if (zoom < GRAPH_MIN_ZOOM)
            zoom = GRAPH_MIN_ZOOM;
        if (zoom > GRAPH_MAX_ZOOM)
            zoom = GRAPH_MAX_ZOOM;

        lastGraphZoom = graphZoom;
        graphZoom = zoom;

        if (graph) {
            graph.setGraphZoom(GRAPH_ZOOM_LEVEL[zoom] / 100);
            invalidateGraph();
        }

        if (updateUi) {
            $(".graph-zoom-control").val(graphZoom);
        }

        $(".graph-zoom-control .noUi-handle").text(GRAPH_ZOOM_LEVEL[graphZoom] + '%');
    }

    function showConfigFile(state) {
            if(hasConfig) {
                if(state == null) { // no state specified, just toggle
                    hasConfigOverlay = !hasConfigOverlay;
                } else { //state defined, just set item
                    hasConfigOverlay = (state)?true:false;
                }
                html.toggleClass("has-config-overlay", hasConfigOverlay);
            }
        }

    function showValueTable(state) {
        if(state == null) { // no state specified, just toggle
            hasTableOverlay = !hasTableOverlay;
        } else { //state defined, just set item
            hasTableOverlay = (state)?true:false;
        }
        html.toggleClass("has-table-overlay", hasTableOverlay);
        updateValuesChart();
    }

    /**
     * Set the index of the log from the log file that should be viewed. Pass "null" as the index to open the first
     * available log.
     */
    function selectLog(logIndex) {
        var
            success = false;

        try {
            if (logIndex === null) {
                for (var i = 0; i < flightLog.getLogCount(); i++) {
                    if (flightLog.openLog(i)) {
                        success = true;
                        currentOffsetCache.index = i;
                        break;
                    }
                }

                if (!success) {
                    throw "No logs in this file could be parsed successfully";
                }
            } else {
                flightLog.openLog(logIndex);
                currentOffsetCache.index = logIndex;
            }
        } catch (e) {
            $("#loading-file-text").hide();
            alert("Error opening log: " + e);
            currentOffsetCache.index = null;
            return;
        }

        if (graph) {
            graph.destroy();
        }


        if((flightLog.getSysConfig().looptime             != null) &&
            (flightLog.getSysConfig().frameIntervalPNum   != null) &&
            (flightLog.getSysConfig().frameIntervalPDenom != null) ) {
                userSettings.analyserSampleRate = 1000000 / (flightLog.getSysConfig().looptime * (validate(flightLog.getSysConfig().pid_process_denom,1)) * flightLog.getSysConfig().frameIntervalPDenom / flightLog.getSysConfig().frameIntervalPNum);
                }

        graph = new FlightLogGrapher(flightLog, activeGraphConfig, canvas, stickCanvas, craftWrapper, analyserCanvas, stepResponseCanvas, userSettings);

        $("#stepResponseAxisRoll").prop('checked', userSettings.stepResponseAxes ? userSettings.stepResponseAxes.roll : true);
        $("#stepResponseAxisPitch").prop('checked', userSettings.stepResponseAxes ? userSettings.stepResponseAxes.pitch : true);
        $("#stepResponseAxisYaw").prop('checked', userSettings.stepResponseAxes ? userSettings.stepResponseAxes.yaw : true);

        setVideoInTime(false);
        setVideoOutTime(false);
        var autoTrimStartTime = applyAutoTrim();

        // Default graphs depend on the fields in a loaded log, not on startup preferences.
        if (!graphConfig) {
            graphConfig = GraphConfig.getExampleGraphConfigs(flightLog, ["Motors", "Gyros"]);
        }
        activeGraphConfig.adaptGraphs(flightLog, graphConfig);

        graph.onSeek = function(offset) {
            //Seek faster
            offset *= 2;

            if (hasVideo) {
                setVideoTime(video.currentTime + offset / 1000000);
            } else {
                setCurrentBlackboxTime(currentBlackboxTime + offset);
            }
            invalidateGraph();
        };

        if (hasVideo) {
            syncLogToVideo();
        } else {
            // Start at beginning:
            currentBlackboxTime = flightLog.getMinTime();
        }

        if (autoTrimStartTime !== false) {
            setCurrentBlackboxTime(autoTrimStartTime);
        }

        renderSelectedLogInfo();

        updateCanvasSize();

        setGraphState(GRAPH_STATE_PAUSED);
        setGraphZoomLevel(graphZoom, true);
    }

    function loadFileMessage(fileName) {
        $("#loading-file-text").text(`Trying to load file ${fileName}...`);
        $("#loading-file-text").show();
    }

    function loadFiles(files) {
        ContextMenu.close();
        for (var i = 0; i < files.length; i++) {
            var
                isLog = files[i].name.match(/\.(BBL|TXT|CFL|BFL|LOG)$/i),
                isVideo = files[i].name.match(/\.(AVI|MOV|MP4|MPEG)$/i),
                isWorkspaces = files[i].name.match(/\.(JSON)$/i);

            loadFileMessage(files[i].name);

            if (!isLog && !isVideo && !isWorkspaces) {
                if (files[i].size < 10 * 1024 * 1024)
                    isLog = true; //Assume small files are logs rather than videos
                else
                    isVideo = true;
            }

            if (isLog) {
                loadLogFile(files[i]);
            } else if (isVideo) {
                loadVideo(files[i]);
            } else if (isWorkspaces) {
                loadWorkspaces(files[i])
            }
        }

        // finally, see if there is an offsetCache value already, and auto set the offset
        for(i=0; i<offsetCache.length; i++) {
            if(
                (currentOffsetCache.log   == offsetCache[i].log)   &&
                (currentOffsetCache.index == offsetCache[i].index) &&
                (currentOffsetCache.video == offsetCache[i].video)    ) {
                    setVideoOffset(offsetCache[i].offset, true);
                }
        }
    }

    // isConfiguration: the file is a CLI dump, whatever its first line says.
    function loadLogFile(file, isConfiguration) {
        var reader = new FileReader();

        reader.onload = function(e) {
            var bytes = e.target.result;

            var fileContents = String.fromCharCode.apply(null, new Uint8Array(bytes, 0, Math.min(100, bytes.byteLength)));

            if(isConfiguration || fileContents.match(/# dump|# diff/i)) { // this is actually a configuration file
                try{

                   // Firstly, is this a configuration defaults file
                   // (the filename contains the word 'default')

                   if( (file.name).match(/default/i) ) {
                        configurationDefaults.loadFile(file);
                   } else {

                       configuration = new Configuration(file, configurationDefaults, showConfigFile); // the configuration class will actually re-open the file as a text object.
                       hasConfig = true;
                       html.toggleClass("has-config", hasConfig);
                   }

                   if (!hasLog) {
                       $("#loading-file-text").text(`Loaded configuration ${file.name}. Open a Blackbox log (.bbl/.bfl) to view it alongside this CLI dump.`);
                   }

                   } catch(e) {
                       $("#loading-file-text").hide();
                       configuration = null;
                       hasConfig = false;
                   }
               return;
            }

            flightLogDataArray = new Uint8Array(bytes);

            try {
                flightLog = new FlightLog(flightLogDataArray);
            } catch (err) {
                $("#loading-file-text").hide();
                alert("Sorry, an error occured while trying to open this log:\n\n" + err);
                return;
            }

            renderLogFileInfo(file);
            currentOffsetCache.log      = file.name; // store the name of the loaded log file
            currentOffsetCache.index    = null;      // and clear the index

            document.title = file.name + ' - Rotorflight Blackbox';

            hasLog = true; html.toggleClass("has-log", hasLog);
            html.toggleClass("has-table", hasTable);
            html.toggleClass("has-craft",              userSettings.drawCraft);
            html.toggleClass("has-sticks",             userSettings.drawSticks);
            html.toggleClass('has-expo-override',      userSettings.graphExpoOverride);
            html.toggleClass('has-smoothing-override', userSettings.graphSmoothOverride);
            html.toggleClass('has-grid-override',      userSettings.graphSmoothOverride);

            fitWindowToToolbar();

            setTimeout(function(){$(window).resize();}, 500 ); // refresh the window size;

            selectLog(null);

            if (graph) {
                (hasAnalyserFullscreen)?html.addClass("has-analyser-fullscreen"):html.removeClass("has-analyser-fullscreen");
                graph.setAnalyser(hasAnalyserFullscreen);
            }

        };

        reader.readAsArrayBuffer(file);
    }

    function loadVideo(file) {
        currentOffsetCache.video = file.name; // store the name of the loaded video
        if (videoURL) {
            URL.revokeObjectURL(videoURL);
            videoURL = false;
        }

        if (!URL.createObjectURL) {
            alert("Sorry, your web browser doesn't support showing videos from your local computer.");
            currentOffsetCache.video = null; // clear the associated video name
            return;
        }

        videoURL = URL.createObjectURL(file);
        video.volume = 1.00;
        video.src = videoURL;

        // Reapply the last playbackRate to the new video
        setPlaybackRate(playbackRate, true);
    }

    function videoLoaded(e) {
        hasVideo = true;
        html.toggleClass("has-video", hasVideo);
        fitWindowToToolbar();

        setGraphState(GRAPH_STATE_PAUSED);
        invalidateGraph();
    }

    function reportVideoError(e) {
        let errorMessage = 'Error while loading the video.';
        if (e.currentTarget.error.code) {
            errorMessage += ' ERROR (' + e.currentTarget.error.code + '): ' + e.currentTarget.error.message;
        }
        alert(errorMessage);
    }

    function onLegendVisbilityChange(hidden) {
        prefs.set('log-legend-hidden', hidden);
        updateCanvasSize();
    }

    function onLegendSelectionChange() {
        hasAnalyser = true;
        graph.setDrawAnalyser(hasAnalyser);
        html.toggleClass("has-analyser", hasAnalyser);
        prefs.set('hasAnalyser', hasAnalyser);
        invalidateGraph();
    }

    function onLegendHighlightChange() {
        invalidateGraph();
    }

    function setMarker(state) { // update marker field
        hasMarker = state;
        html.toggleClass("has-marker",state);
    }

    function setFullscreen(state) { // update fullscreen status
        isFullscreen = state;
        html.toggleClass("is-fullscreen",state);
    }

    this.getMarker = function() { // get marker field
        return {
            state:hasMarker,
            time:markerTime
            };
    }

    this.getBookmarks = function() { // get bookmark events
            var bookmarks = [];
            try {
                    if(bookmarkTimes!=null) {
                            for(var i=0; i<=9; i++) {
                                    if(bookmarkTimes[i]!=null) {
                                            bookmarks[i] = {
                                                    state: (bookmarkTimes[i]!=0),
                                                    time:  bookmarkTimes[i]
                                                    };
                                            } else bookmarks[i] = null;
                            }
                    }
                    return bookmarks;
            } catch(e) {
                    return null;
            }
    }

    this.getBookmarkTimes = function() {
        return bookmarkTimes;
    }

    prefs.get('videoConfig', function(item) {
        if (item) {
            videoConfig = item;
        } else {
            videoConfig = {
                width: 1280,
                height: 720,
                frameRate: 30,
                videoDim: 0.4
            };
        }
    });

    prefs.get('graphConfig', function(item) {
        graphConfig = GraphConfig.load(item);
    });

    // Workspace save/restore to/from file.
    function saveWorkspaces(file) {

        var data; // Data to save

        if(!workspaceGraphConfigs) return null;     // No workspaces to save
        if(!file) file = 'workspaces.json'; // No filename to save to, make one up

        if(typeof workspaceGraphConfigs === "object"){
            data = JSON.stringify(workspaceGraphConfigs, undefined, 4);
        }

        pickSaveFile({
            suggestedName: file,
            description: "Workspace file",
            mimeType: "application/json",
            extension: ".json",
        }).then(function(target) {
            if (target) {
                return target.write(new Blob([data], {type: 'application/json'}));
            }
        }).catch(function(error) {
            reportSaveError(error);
        });
    }

    function upgradeWorkspaceFormat(oldFormat) {
        // Check if upgrade is needed
        if (!oldFormat.graphConfig) { return oldFormat }

        let newFormat = [];

        oldFormat.graphConfig.forEach((element, id) => {
            if (element) {
                let title = "Unnamed";
                if (element.length > 0) {
                    title = element[0].label;
                }

                newFormat[id] = {
                    title: title,
                    graphConfig: element
                }
            }
            else {
                newFormat[id] = null;
            }
        });

        return newFormat;
    }

    function loadWorkspaces(file) {
        var reader = new FileReader();

        reader.onload = function(e) {
            var data = e.target.result;
            var tmp = JSON.parse(data);
            if (tmp.graphConfig) {
                window.alert('Old Workspace format. Upgrading...');
                tmp = upgradeWorkspaceFormat(tmp);
            }
            workspaceGraphConfigs = tmp;
            onSwitchWorkspace(workspaceGraphConfigs, 1);
            window.alert('Workspaces Loaded');
        };

        reader.readAsText(file);
    }

    function exportCsv(file, options={}) {
        // Ask where to save before spending time generating the CSV.
        pickSaveFile({
            suggestedName: file || getLogBaseFilename("log") + ".csv",
            description: "CSV file",
            mimeType: "text/csv",
            extension: ".csv",
        }).then(function(target) {
            if (!target) {
                return;
            }

            let startTime = performance.now();

            CsvExporter(flightLog, options).dump(function(data) {
                console.debug("CSV export finished in", (performance.now() - startTime) / 1000, "secs");
                if (!data) {
                    console.debug("Empty data, nothing to save");
                    return;
                }
                target.write(new Blob([data], {type: 'text/csv'})).catch(function(error) {
                    reportSaveError(error);
                });
            });
        }).catch(function(error) {
            reportSaveError(error);
        });
    }

    function newGraphConfig(newConfig) {
        lastGraphConfig = graphConfig; // Remember the last configuration.
        graphConfig = newConfig;

        activeGraphConfig.adaptGraphs(flightLog, graphConfig);

        prefs.set('graphConfig', graphConfig);
    }

    // Store to local cache and update Workspace Selector control
    function onSwitchWorkspace(newWorkspaces, newAciveId) {
        prefs.set('activeWorkspace', newAciveId);
        prefs.set('workspaceGraphConfigs', newWorkspaces);
        if (workspaceSelection) {
            workspaceSelection.setWorkspaces(newWorkspaces);
            workspaceSelection.setActiveWorkspace(newAciveId);
        }
        if (flightLog && newWorkspaces[newAciveId] && newWorkspaces[newAciveId].graphConfig) {
           newGraphConfig(newWorkspaces[newAciveId].graphConfig);
           setLegendTitle(newWorkspaces[newAciveId].title);
        }
    }

    // Save current config
    function onSaveWorkspace(id, title){
        workspaceGraphConfigs[id] = {
            title: title,
            graphConfig: graphConfig
        };
        onSwitchWorkspace(workspaceGraphConfigs, id)
    }

    // Delete all user saved workspaces; the built-in presets are unaffected
    function onClearWorkspaces() {
        if (!confirm("Delete all of your saved workspaces?\n\nThe built-in preset workspaces are not affected.")) {
            return;
        }
        workspaceGraphConfigs = [];
        activeWorkspace = 1;
        onSwitchWorkspace(workspaceGraphConfigs, activeWorkspace);
        setLegendTitle("Legend");
    }

    // Only replace the heading text so the close button inside it survives
    function setLegendTitle(title) {
        document.getElementById("legend_title").firstChild.nodeValue = title + " ";
    }

    // New workspaces feature; local storage of user configurations
    prefs.get('workspaceGraphConfigs', function(item) {
        if(item) {
            workspaceGraphConfigs = upgradeWorkspaceFormat(item);
        } else {
            workspaceGraphConfigs = [];
        }

        onSwitchWorkspace(workspaceGraphConfigs, activeWorkspace);
    });

    prefs.get('activeWorkspace', function (id){
        if (id) {
            activeWorkspace = id
        }
        else {
            activeWorkspace = 1
        }

        onSwitchWorkspace(workspaceGraphConfigs, activeWorkspace);
    });

    // Get the offsetCache buffer
    prefs.get('offsetCache', function(item) {
        if(item) {
            offsetCache = item;
        }
    })

    activeGraphConfig.addListener(function() {
        invalidateGraph();
    });

    $(document).ready(function() {

        $('[data-toggle="tooltip"]').tooltip({trigger: "hover", placement: "auto bottom"}); // initialise tooltips
        $('[data-toggle="dropdown"]').dropdown(); // initialise menus
        $('a.auto-hide-menu').click(function() {
            var test = $(this).closest('.dropdown').children().first().dropdown("toggle");
        });

        // Get Latest Version Information
        $("#viewer-version").text('Blackbox Explorer v' + VIEWER_VERSION);
        $(".viewer-version", statusBar).text('v'+VIEWER_VERSION);
        try {
            $.getJSON('https://api.github.com/repos/rotorflight/rotorflight-blackbox/releases/latest',{},function(data){
                latestVersion = data;
                if(latestVersion) {
                    $(".btn-viewer-download").text(latestVersion.tag_name);
                    $(".viewer-download").show();
                } else {
                    $(".viewer-download").hide();
                }
                });
        } catch (e)
        {
            console.log('Cannot get latest version information');
            $(".viewer-download").hide();
        }

        graphLegend = new GraphLegend($(".log-graph-legend"), activeGraphConfig, onLegendVisbilityChange, onLegendSelectionChange, onLegendHighlightChange, zoomGraphConfig, expandGraphConfig, newGraphConfig);

        workspaceSelection = new WorkspaceSelection($(".log-workspace-selection"), workspaceGraphConfigs, onSwitchWorkspace, onSaveWorkspace, onClearWorkspaces);
        onSwitchWorkspace(workspaceGraphConfigs, activeWorkspace);

        prefs.get('log-legend-hidden', function(item) {
            if (item) {
                graphLegend.hide();
            }
        });

        /* Always start with the table hidden
        prefs.get('hasTable', function(item) {
           if (item) {
               hasTable = item;
               html.toggleClass("has-table", hasTable);
           }
        });
        */
        hasTable = false;
        html.toggleClass("has-table", hasTable);

        // Reset the analyser window on application startup.
        hasAnalyser = false;
        html.toggleClass("has-analyser", hasAnalyser);

        // Reset the step response window on application startup.
        hasStepResponse = false;
        html.toggleClass("has-stepresponse", hasStepResponse);

        $(".btn-new-window").click(function(e) {
            createNewBlackboxWindow();
        });

        $(".file-open").change(function(e) {
            var
                files = e.target.files;

            loadFiles(files);

            // Clear the files, in this way we can open a file with the same path/name again
            e.target.value = "";
        });

        // New View Controls
        $(".view-video").click(function() {
            viewVideo = !viewVideo;
            html.toggleClass("video-hidden", !viewVideo);
        });

        $(".view-craft").click(function() {
            userSettings.drawCraft = !userSettings.drawCraft;
            html.toggleClass("has-craft", userSettings.drawCraft);
            saveOneUserSetting('drawCraft', userSettings.drawCraft);
        });

        $(".view-sticks").click(function() {
            userSettings.drawSticks = !userSettings.drawSticks;
            graph.setDrawSticks(userSettings.drawSticks);
            html.toggleClass("has-sticks", userSettings.drawSticks);
            saveOneUserSetting('drawSticks', userSettings.drawSticks);
            invalidateGraph();
        });

        $(".view-table").click(function() {
            showValueTable();
            showConfigFile(false); // hide the config file
            /*
            hasTable = !hasTable;
            html.toggleClass("has-table", hasTable);
            prefs.set('hasTable', hasTable);
            */
        });

        $(".view-config").click(function() {
            showValueTable(false); // hide the table
            showConfigFile();
        });

        $(".view-analyser").click(function() {
            // Show the latest graph selected (if any) or the first in the list.
            if (activeGraphConfig.selectedFieldName != null) {
                hasAnalyser = !hasAnalyser;
            } else {
                var graphs = activeGraphConfig.getGraphs();
                if (graphs.length == 0 || graphs[0].fields.length == 0) {
                    hasAnalyser = false;
                } else {
                    activeGraphConfig.selectedFieldName = graphs[0].fields[0].friendlyName;
                    activeGraphConfig.selectedGraphIndex = 0;
                    activeGraphConfig.selectedFieldIndex = 0;
                    hasAnalyser = true;
                }
            }

            graph.setDrawAnalyser(hasAnalyser);
            html.toggleClass("has-analyser", hasAnalyser);
            prefs.set('hasAnalyser', hasAnalyser);
            invalidateGraph();
        });

        $(".view-analyser-fullscreen").click(function() {
            if(hasAnalyser) {
                hasAnalyserFullscreen = !hasAnalyserFullscreen;
            } else hasAnalyserFullscreen = false;
            (hasAnalyserFullscreen)?html.addClass("has-analyser-fullscreen"):html.removeClass("has-analyser-fullscreen");
            graph.setAnalyser(hasAnalyserFullscreen);
            invalidateGraph();
        });

        $(".view-stepresponse").click(function() {
            hasStepResponse = !hasStepResponse;
            graph.setDrawStepResponse(hasStepResponse);
            html.toggleClass("has-stepresponse", hasStepResponse);
            prefs.set('hasStepResponse', hasStepResponse);
            invalidateGraph();
        });

        $(".view-stepresponse-fullscreen").click(function() {
            if(hasStepResponse) {
                hasStepResponseFullscreen = !hasStepResponseFullscreen;
            } else hasStepResponseFullscreen = false;
            (hasStepResponseFullscreen)?html.addClass("has-stepresponse-fullscreen"):html.removeClass("has-stepresponse-fullscreen");
            graph.setStepResponse(hasStepResponseFullscreen);
            invalidateGraph();
        });

        $("#stepResponseAxisRoll").change(function() {
            graph.setStepResponseAxisEnabled('roll', $(this).prop('checked'));
        });

        $("#stepResponseAxisPitch").change(function() {
            graph.setStepResponseAxisEnabled('pitch', $(this).prop('checked'));
        });

        $("#stepResponseAxisYaw").change(function() {
            graph.setStepResponseAxisEnabled('yaw', $(this).prop('checked'));
        });

        $(".view-zoom-in").click(function() {
            zoomIn();
        });

        $(".view-zoom-out").click(function() {
            zoomOut();
        });

        $(".toggle-smoothing").click(function () {
            toggleOverrideStatus('graphSmoothOverride', 'has-smoothing-override');
        });

        $(".toggle-expo").click(function () {
            toggleOverrideStatus('graphExpoOverride', 'has-expo-override');
        });

        $(".toggle-grid").click(function () {
            toggleOverrideStatus('graphGridOverride', 'has-grid-override');
        });

        var logJumpBack = function(fast, slow) {
            var scrollTime  = SMALL_JUMP_TIME;
            if(fast!=null) scrollTime = (fast!=0)?(graph.getWindowWidthTime() * fast):scrollTime;
            if (hasVideo) {
                if(slow) { scrollTime = (1/60) * 1000000; } // Assume 60Hz video
                setVideoTime(video.currentTime - scrollTime / 1000000);
            } else {
                var currentFrame = flightLog.getCurrentFrameAtTime((hasVideo)?video.currentTime:currentBlackboxTime);
                if (currentFrame && currentFrame.previous && slow) {
                    setCurrentBlackboxTime(currentFrame.previous[FlightLogParser.prototype.FLIGHT_LOG_FIELD_INDEX_TIME]);
                } else {
                    setCurrentBlackboxTime(currentBlackboxTime - scrollTime);
                }
            }

            setGraphState(GRAPH_STATE_PAUSED);
        };
        $(".log-jump-back").click(function() {logJumpBack(false);});

        var logJumpForward = function(fast, slow) {

            var scrollTime = SMALL_JUMP_TIME;
            if(fast!=null) scrollTime = (fast!=0)?(graph.getWindowWidthTime() * fast):scrollTime;
            if (hasVideo) {
                if(slow) { scrollTime = (1/60) * 1000000; } // Assume 60Hz video
                setVideoTime(video.currentTime + scrollTime / 1000000);
            } else {
                var currentFrame = flightLog.getCurrentFrameAtTime((hasVideo)?video.currentTime:currentBlackboxTime);
                if (currentFrame && currentFrame.next && slow) {
                    setCurrentBlackboxTime(currentFrame.next[FlightLogParser.prototype.FLIGHT_LOG_FIELD_INDEX_TIME]);
                } else {
                    setCurrentBlackboxTime(currentBlackboxTime + scrollTime);
                }
            }

            setGraphState(GRAPH_STATE_PAUSED);
        };
        $(".log-jump-forward").click(function() {logJumpForward(false);});

        var logJumpStart = function() {
            setCurrentBlackboxTime(flightLog.getMinTime());
            setGraphState(GRAPH_STATE_PAUSED);
        };
        $(".log-jump-start").click(logJumpStart);

        var logJumpEnd = function() {
            setCurrentBlackboxTime(flightLog.getMaxTime());
            setGraphState(GRAPH_STATE_PAUSED);
        };
        $(".log-jump-end").click(logJumpEnd);

        var videoJumpStart = function() {
            setVideoTime(0);
            setGraphState(GRAPH_STATE_PAUSED);
        };
        $(".video-jump-start").click(videoJumpStart);

        var videoJumpEnd = function() {
            if (video.duration) {
                setVideoTime(video.duration);
                setGraphState(GRAPH_STATE_PAUSED);
            }
        };
        $(".video-jump-end").click(videoJumpEnd);

        var logPlayPause = function() {
            if (graphState == GRAPH_STATE_PAUSED) {
                setGraphState(GRAPH_STATE_PLAY);
            } else {
                setGraphState(GRAPH_STATE_PAUSED);
            }
        };
        $(".log-play-pause").click(logPlayPause);

        var logSyncHere = function() {
            setVideoOffset(video.currentTime, true);
        };
        $(".log-sync-here").click(logSyncHere);

        var logSyncBack = function() {
            setVideoOffset(videoOffset - 1 / 15, true);
        };
        $(".log-sync-back").click(logSyncBack);

        var logSyncForward = function() {
            setVideoOffset(videoOffset + 1 / 15, true);
        };
        $(".log-sync-forward").click(logSyncForward);

        var logSmartSync = function() {
            if (hasMarker && hasVideo && hasLog) { // adjust the video sync offset and remove marker
                try {
                    setVideoOffset(videoOffset + (stringTimetoMsec($(".marker-offset", statusBar).text()) / 1000000), true);
                } catch (e) {
                    console.log('Failed to set video offset');
                }
            }
            setMarker(!hasMarker);
            $(".marker-offset", statusBar).css('visibility', (hasMarker)?'visible':'hidden');
            invalidateGraph();
        };
        $(".log-smart-sync").click(logSmartSync);


        $(".video-offset").change(function() {
            var offset = parseFloat(this.value);

            if (!isNaN(offset)) {
                setVideoOffset(offset, true);
            }
        });

        // Add user configurable start time
        $(".graph-time").change(function() {

            // the log is offset by the minTime
            var newTime = stringTimetoMsec($(".graph-time").val());

            if (!isNaN(newTime)) {
                if (hasVideo) {
                    setVideoTime(newTime / 1000000 + videoOffset);
                } else {
                    newTime += flightLog.getMinTime();
                    setCurrentBlackboxTime(newTime);
                }
                invalidateGraph();
            }
        });

        function expandGraphConfig(index) { // Put each of the fields into a seperate graph

            var expandedGraphConfig = [];

            for(var i=0; i< graphConfig[index].fields.length; i++) {                    // Loop through each of the fields
            var singleGraph = {fields: [], label:'', height: 1 };
                singleGraph.fields.push(graphConfig[index].fields[i]);
                singleGraph.label = graphConfig[index].fields[i].name;
                expandedGraphConfig.push(singleGraph);
            }

            newGraphConfig(expandedGraphConfig);
            invalidateGraph();

        }

        function zoomGraphConfig(index) { // Put each of the fields onto one graph and clear the others

            if(graphConfig.length == 1) { // if there is only one graph, then return to previous configuration
                if (lastGraphConfig != null) {
                    newGraphConfig(lastGraphConfig);
                }
            } else {

                var expandedGraphConfig = [];
                var singleGraph = {fields: [], label:'', height: 1 };


                for(var i=0; i< graphConfig[index].fields.length; i++) {                    // Loop through each of the fields
                    singleGraph.fields.push(graphConfig[index].fields[i]);
                    singleGraph.label = graphConfig[index].label;
                }
                expandedGraphConfig.push(singleGraph);

                newGraphConfig(expandedGraphConfig);
            }
            invalidateGraph();

        }

        var
            graphConfigDialog = new GraphConfigurationDialog($("#dlgGraphConfiguration"), function(newConfig) {
                newGraphConfig(newConfig);
            }),

            headerDialog = new HeaderDialog($("#dlgHeaderDialog"), function(newSysConfig) {
                if(newSysConfig!=null) {
                    prefs.set('lastHeaderData', newSysConfig);
                    flightLog.setSysConfig(newSysConfig);

                    // Save Current Position then re-calculate all the log information
                    var activePosition = (hasVideo)?video.currentTime:currentBlackboxTime;

                    selectLog(null);
                    if (hasVideo) {
                        setVideoTime(activePosition);
                    } else {
                        setCurrentBlackboxTime(activePosition);
                    }
                }
            }),

            keysDialog = new KeysDialog($("#dlgKeysDialog")),

            userSettingsDialog = new UserSettingsDialog($("#dlgUserSettings"),
            function(defaultSettings) { // onLoad
                prefs.get('userSettings', function(item) {
                    if (item) {
                        userSettings = $.extend({}, defaultSettings, item);
                    } else {
                        userSettings = defaultSettings;
                    }

                    // Apply seekbar profile hints setting
                    if(seekBar != null && userSettings.seekbarPIDProfileColorBands !== undefined) {
                        seekBar.setPIDProfileColorBandsEnabled(userSettings.seekbarPIDProfileColorBands);
                    }
                });
            },

            function(newSettings) { // onSave
                    // Only re-apply auto trim if its own settings changed, so saving an unrelated setting doesn't
                    // throw away In/Out points the user has adjusted by hand since the log was opened
                    var autoTrimChanged = ['autoTrim', 'autoTrimStart', 'autoTrimStop', 'autoTrimOffset'].some(function(key) {
                        return userSettings[key] !== newSettings[key];
                    });

                    userSettings = newSettings;

                    prefs.set('userSettings', newSettings);

                    // update seekbar profile hints
                    if(seekBar != null && newSettings.seekbarPIDProfileColorBands !== undefined) {
                        seekBar.setPIDProfileColorBandsEnabled(newSettings.seekbarPIDProfileColorBands);
                        seekBar.repaint();
                    }

                    // refresh the craft model
                    if(graph!=null) {
                        graph.refreshOptions(newSettings);
                        graph.refreshLogo();
                        updateCanvasSize();
                    }

                    // re-apply auto trim immediately in case it was just enabled/changed on an already-open log
                    if (autoTrimChanged) {
                        applyAutoTrim();
                    }

                }),

                exportDialog = new VideoExportDialog($("#dlgVideoExport"), function(newConfig) {
                    videoConfig = newConfig;

                    prefs.set('videoConfig', newConfig);
                }),

                flightAnalysisDialog = new FlightAnalysisDialog($("#dlgFlightAnalysis"));

        $(".open-graph-configuration-dialog").click(function(e) {
            e.preventDefault();

            graphConfigDialog.show(flightLog, activeGraphConfig.getGraphs());
        });

        $(".open-header-dialog").click(function(e) {
            headerDialog.show(flightLog.getSysConfig());
            e.preventDefault();
        });

        $(".open-keys-dialog").click(function(e) {
            e.preventDefault();

            keysDialog.show();
        });

        $(".open-user-settings-dialog").click(function(e) {
            e.preventDefault();

            userSettingsDialog.show(flightLog, userSettings);
        });

        $(".open-flight-analysis-dialog").click(function(e) {
            e.preventDefault();

            flightAnalysisDialog.show(flightLog);
        });

        $(".marker-offset", statusBar).click(function(e) {
                setCurrentBlackboxTime(markerTime);
                invalidateGraph();
        });

        for(var i=1; i< 9; i++) { // Loop through all the bookmarks.
            $('.bookmark-'+i, statusBar).click(function() {
                    setCurrentBlackboxTime(bookmarkTimes[parseInt(this.className.slice(-1))]);
                    invalidateGraph();
            });
        }

        $('.bookmark-clear', statusBar).click(function() {
            bookmarkTimes = null;
            for(var i=1; i<=9; i++) {
                $('.bookmark-'+ i, statusBar).css('visibility', 'hidden' );
            }
            $('.bookmark-clear', statusBar).css('visibility', 'hidden' );
                invalidateGraph();
        });

        $('.configuration-file-name', statusBar).click(function(e) {
            showConfigFile(true); // show the config file
            e.preventDefault();
        });

        $(".btn-workspaces-export").click(function(e) {
            setGraphState(GRAPH_STATE_PAUSED);
            saveWorkspaces();
            e.preventDefault();
        });

        $(".btn-csv-export").click(function(e) {
            setGraphState(GRAPH_STATE_PAUSED);
            exportCsv();
            e.preventDefault();
        });

        if (FlightLogVideoRenderer.isSupported()) {
            $(".btn-video-export").click(function(e) {
                setGraphState(GRAPH_STATE_PAUSED);

                exportDialog.show(flightLog, {
                    graphConfig: activeGraphConfig,
                    inTime: videoExportInTime,
                    outTime: videoExportOutTime,
                    flightVideo: (hasVideo && viewVideo) ? video.cloneNode() : false,
                    flightVideoOffset: videoOffset,
                    hasCraft: userSettings.drawCraft,
                    hasAnalyser: hasAnalyser,
                    hasSticks: userSettings.drawSticks
                }, videoConfig);

                e.preventDefault();
            });
        } else {
            $(".btn-video-export")
                .addClass('disabled')
                .css('pointer-events', 'all !important')
                .attr({
                    'data-toggle': 'tooltip',
                    'data-placement': 'bottom',
                    'title': "Not supported by your browser, use Google Chrome instead"
                })
                .tooltip();
        }

        $(window).resize(function() { updateCanvasSize(); /*updateHeaderSize()*/ });

        function updateHeaderSize() {
            var newHeight = $(".video-top-controls").height() - 20; // 23px offset
            $(".log-graph").css("top", newHeight+"px");
            $(".log-graph-config").css("top", newHeight+"px");
            $(".log-seek-bar").css("top", newHeight+"px");
            $(".log-field-values").css("top", newHeight+"px");
            invalidateGraph();
        }

        function savePenDefaults(graphConfig, graph, field) {
            /**
             * graphConfig is the current graph configuration
             * group is the set of pens to change, null means individual pen within group
             * field is the actual pen to change, null means all pens within group
             */

            if(graph==null && field==null) return false; // no pen specified, just exit

            if(graph!=null && field==null) { // save ALL pens withing group
                for(var i=0; i<graphConfig[parseInt(graph)].fields.length; i++) {
                    if(graphConfig[parseInt(graph)].fields[i].default==null) {
                        graphConfig[parseInt(graph)].fields[i].default = [];
                        graphConfig[parseInt(graph)].fields[i].default.smoothing   = graphConfig[parseInt(graph)].fields[i].smoothing;
                        graphConfig[parseInt(graph)].fields[i].default.outputRange = graphConfig[parseInt(graph)].fields[i].curve.outputRange;
                        graphConfig[parseInt(graph)].fields[i].default.power       = graphConfig[parseInt(graph)].fields[i].curve.power;
                    }
                }
                return '<h4>Stored defaults for all pens</h4>';
            }
            if(graph!=null && field!=null) { // restore single pen
                if(graphConfig[parseInt(graph)].fields[parseInt(field)].default==null) {
                    graphConfig[parseInt(graph)].fields[parseInt(field)].default = [];
                    graphConfig[parseInt(graph)].fields[parseInt(field)].default.smoothing    = graphConfig[parseInt(graph)].fields[parseInt(field)].smoothing;
                    graphConfig[parseInt(graph)].fields[parseInt(field)].default.outputRange  = graphConfig[parseInt(graph)].fields[parseInt(field)].curve.outputRange;
                    graphConfig[parseInt(graph)].fields[parseInt(field)].default.power        = graphConfig[parseInt(graph)].fields[parseInt(field)].curve.power;
                    return '<h4>Stored defaults for single pen</h4>';
                }
            }
            return false; // nothing was changed

        }

        function restorePenDefaults(graphConfig, graph, field) {
            /**
             * graphConfig is the current graph configuration
             * group is the set of pens to change, null means individual pen within group
             * field is the actual pen to change, null means all pens within group
             */

            if(graph==null && field==null) return false; // no pen specified, just exit

            if(graph!=null && field==null) { // restore ALL pens withing group
                for(var i=0; i<graphConfig[parseInt(graph)].fields.length; i++) {
                    if(graphConfig[parseInt(graph)].fields[i].default!=null) {
                        graphConfig[parseInt(graph)].fields[i].smoothing         = graphConfig[parseInt(graph)].fields[i].default.smoothing;
                        graphConfig[parseInt(graph)].fields[i].curve.outputRange = graphConfig[parseInt(graph)].fields[i].default.outputRange;
                        graphConfig[parseInt(graph)].fields[i].curve.power       = graphConfig[parseInt(graph)].fields[i].default.power;
                    } else return false;
                }
                return '<h4>Restored defaults for all pens</h4>';
            }
            if(graph!=null && field!=null) { // restore single pen
                if(graphConfig[parseInt(graph)].fields[parseInt(field)].default!=null) {
                    graphConfig[parseInt(graph)].fields[parseInt(field)].smoothing         = graphConfig[parseInt(graph)].fields[parseInt(field)].default.smoothing;
                    graphConfig[parseInt(graph)].fields[parseInt(field)].curve.outputRange = graphConfig[parseInt(graph)].fields[parseInt(field)].default.outputRange;
                    graphConfig[parseInt(graph)].fields[parseInt(field)].curve.power       = graphConfig[parseInt(graph)].fields[parseInt(field)].default.power;
                    return '<h4>Restored defaults for single pen</h4>';
                } else return false;
            }
            return false; // nothing was changed
        }

        function changePenSmoothing(graphConfig, graph, field, delta) {
            /**
             * graphConfig is the current graph configuration
             * group is the set of pens to change, null means individual pen within group
             * field is the actual pen to change, null means all pens within group
             * delta is the direction false is down, true is up
             */

            const range = { min:0, max:10000 }; // actually in milliseconds!
            const scroll = 1000; // actually in milliseconds

            if(graph==null && field==null) return false; // no pen specified, just exit

            savePenDefaults(graphConfig, graph, field); // only updates defaults if they are not already set

            var changedValue = '<h4>Smoothing</h4>';
            if(graph!=null && field==null) { // change ALL pens withing group
                for(var i=0; i<graphConfig[parseInt(graph)].fields.length; i++) {
                    graphConfig[parseInt(graph)].fields[i].smoothing += ((delta)?-scroll:+scroll);
                    graphConfig[parseInt(graph)].fields[i].smoothing = constrain(graphConfig[parseInt(graph)].fields[i].smoothing, range.min, range.max);
                    changedValue += graphConfig[parseInt(graph)].fields[i].friendlyName + ' ' + (graphConfig[parseInt(graph)].fields[i].smoothing / 100).toFixed(2)+ '%\n';
                }
                return changedValue;
            }
            if(graph!=null && field!=null) { // change single pen
                graphConfig[parseInt(graph)].fields[parseInt(field)].smoothing += ((delta)?-scroll:+scroll);
                graphConfig[parseInt(graph)].fields[parseInt(field)].smoothing = constrain(graphConfig[parseInt(graph)].fields[parseInt(field)].smoothing, range.min, range.max);
                return changedValue + graphConfig[parseInt(graph)].fields[parseInt(field)].friendlyName + ' ' + (graphConfig[parseInt(graph)].fields[parseInt(field)].smoothing / 100).toFixed(2) + '%\n';
            }
            return false; // nothing was changed
        }

        function changePenZoom(graphConfig, graph, field, delta) {
            /**
             * graphConfig is the current graph configuration
             * group is the set of pens to change, null means individual pen within group
             * field is the actual pen to change, null means all pens within group
             * delta is the direction false is down, true is up
             */

            const range = { min:0.10, max:10.0 };    // 1.0 is actually 100 percent linear!
            const scroll = 0.10;

            if(graph==null && field==null) return false; // no pen specified, just exit

            savePenDefaults(graphConfig, graph, field); // only updates defaults if they are not already set

            var changedValue = '<h4>Zoom</h4>';
            if(graph!=null && field==null) { // change ALL pens withing group
                for(var i=0; i<graphConfig[parseInt(graph)].fields.length; i++) {
                    graphConfig[parseInt(graph)].fields[i].curve.outputRange += ((delta)?-scroll:+scroll);
                    graphConfig[parseInt(graph)].fields[i].curve.outputRange = constrain(graphConfig[parseInt(graph)].fields[i].curve.outputRange, range.min, range.max);
                    changedValue += graphConfig[parseInt(graph)].fields[i].friendlyName + ' x' + (graphConfig[parseInt(graph)].fields[i].curve.outputRange).toFixed(1)+ '\n';
                }
                return changedValue;
            }
            if(graph!=null && field!=null) { // change single pen
                graphConfig[parseInt(graph)].fields[parseInt(field)].curve.outputRange += ((delta)?-scroll:+scroll);
                graphConfig[parseInt(graph)].fields[parseInt(field)].curve.outputRange = constrain(graphConfig[parseInt(graph)].fields[parseInt(field)].curve.outputRange, range.min, range.max);
                return changedValue + graphConfig[parseInt(graph)].fields[parseInt(field)].friendlyName + ' x' + (graphConfig[parseInt(graph)].fields[parseInt(field)].curve.outputRange).toFixed(1) + '\n';;
            }
            return false; // nothing was changed
        }

        function changePenExpo(graphConfig, graph, field, delta) {
            /**
             * graphConfig is the current graph configuration
             * group is the set of pens to change, null means individual pen within group
             * field is the actual pen to change, null means all pens within group
             * delta is the direction false is down, true is up
             */

            const range = { min:0.05, max:1.0 };    // 1.0 is actually 100 percent linear!
            const scroll = 0.05;

            if(graph==null && field==null) return false; // no pen specified, just exit

            savePenDefaults(graphConfig, graph, field); // only updates defaults if they are not already set

            var changedValue = '<h4>Expo</h4>';
            if(graph!=null && field==null) { // change ALL pens withing group
                for(var i=0; i<graphConfig[parseInt(graph)].fields.length; i++) {
                    graphConfig[parseInt(graph)].fields[i].curve.power += ((delta)?-scroll:+scroll);
                    graphConfig[parseInt(graph)].fields[i].curve.power = constrain(graphConfig[parseInt(graph)].fields[i].curve.power, range.min, range.max);
                    changedValue += graphConfig[parseInt(graph)].fields[i].friendlyName + ' ' + (graphConfig[parseInt(graph)].fields[i].curve.power * 100).toFixed(2)+ '%\n';
                }
                return changedValue;
            }
            if(graph!=null && field!=null) { // change single pen
                graphConfig[parseInt(graph)].fields[parseInt(field)].curve.power += ((delta)?-scroll:+scroll);
                graphConfig[parseInt(graph)].fields[parseInt(field)].curve.power = constrain(graphConfig[parseInt(graph)].fields[parseInt(field)].curve.power, range.min, range.max);
                return changedValue + graphConfig[parseInt(graph)].fields[parseInt(field)].friendlyName + ' ' + (graphConfig[parseInt(graph)].fields[parseInt(field)].curve.power * 100).toFixed(2) + '%\n';;
            }
            return false; // nothing was changed
        }

        function saveOneUserSetting(name, value) {
            prefs.get('userSettings', function(data) {
                data[name] = value;
                prefs.set('userSettings', data);
            });
        }

        function toggleOverrideStatus(userSetting, className) {
            userSettings[userSetting] = !userSettings[userSetting]; // toggle current setting
            html.toggleClass(className, userSettings[userSetting]);
            saveOneUserSetting(userSetting, userSettings[userSetting]);
            graph.refreshOptions(userSettings);
            graph.refreshGraphConfig();
            invalidateGraph();
        }


        $('.log-graph-legend').on("mousedown", function(e) {

            if(e.which != 2) return; // is it the middle mouse button, no, then ignore

            if($(e.target).hasClass('graph-legend-group') || $(e.target).hasClass('graph-legend-field')) {
                var refreshRequired = restorePenDefaults(activeGraphConfig.getGraphs(), $(e.target).attr('graph'), $(e.target).attr('field'));

                if(refreshRequired) {
                    graph.refreshGraphConfig();
                    invalidateGraph();
                    mouseNotification.show($('.log-graph'), null, null, refreshRequired, 1000, null, 'bottom-right', 0);
                }
                e.preventDefault();
                return;
            }
        });

        function clampToLog(time) {
            return Math.min(Math.max(time, flightLog.getMinTime()), flightLog.getMaxTime());
        }

        // Position of pageX across the graph canvas, from -0.5 (left edge) to 0.5 (right edge)
        function graphOffsetAtPageX(pageX) {
            return (pageX - $(canvas).offset().left) / $(canvas).width() - 0.5;
        }

        function graphTimeAtPageX(pageX) {
            return currentBlackboxTime + graphOffsetAtPageX(pageX) * graph.getWindowWidthTime();
        }

        // Zoom by the given number of levels, keeping the time under pageX in the same place on screen
        function zoomGraphAtPageX(steps, pageX) {
            var
                offset = graphOffsetAtPageX(pageX),
                timeAtCursor = currentBlackboxTime + offset * graph.getWindowWidthTime(),
                oldZoom = graphZoom;

            setGraphZoomLevel(graphZoom + steps, true);

            if (graphZoom != oldZoom) {
                setCurrentBlackboxTime(clampToLog(timeAtCursor - offset * graph.getWindowWidthTime()));
                setGraphState(GRAPH_STATE_PAUSED);
            }
        }

        var
            // Wheel travel (in pixels) per zoom level: one notch of a mouse wheel, or a short trackpad swipe
            WHEEL_ZOOM_STEP = 100,
            wheelZoomTravel = 0;

        // Bound natively rather than with jQuery, because document-level wheel listeners default to passive and
        // couldn't then stop the page scrolling or the browser zooming
        document.addEventListener("wheel", function(e) {
            if ($(e.target).hasClass('no-wheel')) { // prevent mousewheel scrolling on non scrollable elements.
                e.preventDefault();
                return;
            }

            if (!graph || $(e.target).parents('.modal').length != 0) {
                return;
            }

            var
                scale = (e.deltaMode == 1) ? 40 : (e.deltaMode == 2) ? 800 : 1, // lines or pages to pixels
                deltaX = e.deltaX * scale,
                deltaY = e.deltaY * scale;

            if (e.target === canvas) {
                e.preventDefault();

                // Shift+wheel scrubs; some browsers already report it as horizontal movement
                if (e.shiftKey && deltaX == 0) {
                    deltaX = deltaY;
                    deltaY = 0;
                }

                if (Math.abs(deltaX) > Math.abs(deltaY)) {
                    // Scrub through time: 10% of the visible window per wheel notch
                    setCurrentBlackboxTime(clampToLog(currentBlackboxTime + deltaX / WHEEL_ZOOM_STEP * 0.1 * graph.getWindowWidthTime()));
                    setGraphState(GRAPH_STATE_PAUSED);
                } else if (deltaY != 0) {
                    // Zoom, wheel up/pinch out to zoom in. Accumulate so trackpads' many small deltas zoom at a sane rate.
                    if (Math.sign(wheelZoomTravel) == Math.sign(deltaY)) {
                        wheelZoomTravel = 0;
                    }
                    wheelZoomTravel -= deltaY;

                    var steps = Math.trunc(wheelZoomTravel / WHEEL_ZOOM_STEP);

                    if (steps != 0) {
                        wheelZoomTravel -= steps * WHEEL_ZOOM_STEP;
                        zoomGraphAtPageX(steps, e.pageX);
                    }
                }
                return;
            }

            if ($(e.target).hasClass('field-quick-adjust') && deltaY != 0) {
                var
                    wheelUp = deltaY < 0,
                    refreshRequired = false;

                if (e.shiftKey) { // change zoom
                    refreshRequired = changePenZoom(activeGraphConfig.getGraphs(), $(e.target).attr('graph'), $(e.target).attr('field'), wheelUp);
                    e.preventDefault();
                } else if (e.altKey) { // change Expo
                    refreshRequired = changePenExpo(activeGraphConfig.getGraphs(), $(e.target).attr('graph'), $(e.target).attr('field'), wheelUp);
                    e.preventDefault();
                } else if (e.ctrlKey){ // Change smoothing
                    refreshRequired = changePenSmoothing(activeGraphConfig.getGraphs(), $(e.target).attr('graph'), $(e.target).attr('field'), wheelUp);
                    e.preventDefault();
                }

                if(refreshRequired) {
                    graph.refreshGraphConfig();
                    invalidateGraph();
                    mouseNotification.show($('.log-graph'), null, null, refreshRequired, 750, null, 'bottom-right', 0);
                }
            }
        }, {passive: false});

        function placeMarkerAt(time) {
            markerTime = time;
            setMarker(true);
            $(".marker-offset", statusBar).css('visibility', 'visible');
            invalidateGraph();
        }

        function removeMarker() {
            setMarker(false);
            $(".marker-offset", statusBar).css('visibility', 'hidden');
            invalidateGraph();
        }

        // Bookmark slots are 1 to 9, matching the Alt+1..9 recall shortcuts
        function firstFreeBookmarkSlot() {
            for (var slot = 1; slot <= 9; slot++) {
                if (!bookmarkTimes || bookmarkTimes[slot] == null) {
                    return slot;
                }
            }
            return null;
        }

        function addBookmarkAt(slot, time) {
            if (bookmarkTimes == null) {
                bookmarkTimes = [];
            }
            bookmarkTimes[slot] = time;

            $('.bookmark-' + slot, statusBar).css('visibility', 'visible');
            $('.bookmark-clear', statusBar).css('visibility', 'visible');
            invalidateGraph();
        }

        function showGraphContextMenu(time, pageX, pageY) {
            var
                hasRange = videoExportInTime !== false || videoExportOutTime !== false,
                bookmarkSlot = firstFreeBookmarkSlot(),
                canExportVideo = !$(".btn-video-export").hasClass("disabled");

            ContextMenu.show([
                {header: "At " + formatTime((time - flightLog.getMinTime()) / 1000, true)},
                {label: "Go to here", action: function() {
                    setCurrentBlackboxTime(time);
                    setGraphState(GRAPH_STATE_PAUSED);
                }},
                {divider: true},
                {label: "Set start here", shortcut: "I", action: function() { setVideoInTime(time); }},
                {label: "Set end here", shortcut: "O", action: function() { setVideoOutTime(time); }},
                {label: "Clear start and end", disabled: !hasRange, action: function() {
                    setVideoInTime(false);
                    setVideoOutTime(false);
                }},
                {divider: true},
                hasMarker
                    ? {label: "Remove marker", shortcut: "M", action: removeMarker}
                    : {label: "Place marker here", shortcut: "M", action: function() { placeMarkerAt(time); }},
                bookmarkSlot
                    ? {label: "Add bookmark " + bookmarkSlot + " here", shortcut: "Alt+Shift+" + bookmarkSlot, action: function() { addBookmarkAt(bookmarkSlot, time); }}
                    : {label: "All 9 bookmarks in use", disabled: true},
                {divider: true},
                {label: "Zoom in here", shortcut: "Wheel", action: function() {
                    setCurrentBlackboxTime(time);
                    setGraphZoomLevel(graphZoom + 2, true);
                    setGraphState(GRAPH_STATE_PAUSED);
                }},
                {label: "Zoom out", action: function() { setGraphZoomLevel(graphZoom - 2, true); }},
                {label: "Reset zoom", disabled: graphZoom == GRAPH_DEFAULT_ZOOM, action: function() { setGraphZoomLevel(GRAPH_DEFAULT_ZOOM, true); }},
                {divider: true},
                {label: hasRange ? "Export video of start to end…" : "Export video…", disabled: !canExportVideo, action: function() {
                    $(".btn-video-export").first().trigger("click");
                }},
                {label: "Save graph as image…", shortcut: "Alt+S", action: makeScreenshot},
            ], pageX, pageY);
        }

        $(canvas).on("contextmenu", function(e) {
            if (!graph) {
                return;
            }
            e.preventDefault();
            showGraphContextMenu(clampToLog(graphTimeAtPageX(e.pageX)), e.pageX, e.pageY);
        });

        $(seekBarCanvas).on("contextmenu", function(e) {
            if (!graph) {
                return;
            }
            e.preventDefault();
            showGraphContextMenu(seekBar.getTimeAtPageX(e.pageX), e.pageX, e.pageY);
        });

        $(document).keydown(function(e) {
            // Pressing any key hides dropdown menus
            //$(".dropdown-toggle").dropdown("toggle");

            var shifted = (e.altKey || e.shiftKey || e.ctrlKey || e.metaKey);
            if(e.which === 13 && e.target.type === 'text' && $(e.target).parents('.modal').length == 0) {
                // pressing return on a text field clears the focus.
                $(e.target).blur();
            }
            // keyboard controls are disabled on modal dialog boxes and text entry fields
            if (graph && e.target.type != 'text' && $(e.target).parents('.modal').length == 0) {
                switch (e.which) {
                    case "I".charCodeAt(0):
                        if (!(shifted)) {
                            if (videoExportInTime === currentBlackboxTime) {
                                setVideoInTime(false)
                            } else {
                                setVideoInTime(currentBlackboxTime);
                            }
                        }

                        e.preventDefault();
                    break;
                    case "O".charCodeAt(0):
                        if (!(shifted)) {
                            if (videoExportOutTime === currentBlackboxTime) {
                                setVideoOutTime(false);
                            } else {
                                setVideoOutTime(currentBlackboxTime);
                            }
                        }
                        e.preventDefault();
                    break;
                    case "M".charCodeAt(0):
                        if (e.altKey) { // adjust the video sync offset and remove marker
                          logSmartSync();
                        } else { // Add a marker to graph window
                            markerTime = currentBlackboxTime;
                            setMarker(!hasMarker);
                            $(".marker-offset", statusBar).text('Marker Offset ' + formatTime(0)).css('visibility', (hasMarker)?'visible':'hidden');
                            invalidateGraph();
                        }
                        e.preventDefault();
                    break;

                    case "C".charCodeAt(0):
                        if(!(shifted)) {
                            showValueTable(false); // hide the values table if shown
                            showConfigFile(); // toggle the config file popup
                            e.preventDefault();
                        }
                    break;

                    case "A".charCodeAt(0):
                        if(!(shifted)) {
                            if(activeGraphConfig.selectedFieldName != null) {
                                hasAnalyser = !hasAnalyser;
                            } else hasAnalyser = false;
                            graph.setDrawAnalyser(hasAnalyser);
                            html.toggleClass("has-analyser", hasAnalyser);
                            prefs.set('hasAnalyser', hasAnalyser);
                            invalidateGraph();
                            e.preventDefault();
                        } else { // Maximize
                            if(hasAnalyser) {
                                hasAnalyserFullscreen = !hasAnalyserFullscreen;
                            } else hasAnalyserFullscreen = false;
                            (hasAnalyserFullscreen)?html.addClass("has-analyser-fullscreen"):html.removeClass("has-analyser-fullscreen");
                            graph.setAnalyser(hasAnalyserFullscreen);
                            invalidateGraph();
                        }
                        break;

                    case "H".charCodeAt(0):
                        if(!(shifted)) {
                            headerDialog.show(flightLog.getSysConfig());
                            e.preventDefault();
                        }
                        break;

                    case "T".charCodeAt(0):
                        if(!(shifted)) {
                            showValueTable();
                            showConfigFile(false); // hide the config file (if shown)
                            invalidateGraph();
                            e.preventDefault();
                        }
                    break;

                    // Workspace shortcuts
                    case "0".charCodeAt(0):
                    case "1".charCodeAt(0):
                    case "2".charCodeAt(0):
                    case "3".charCodeAt(0):
                    case "4".charCodeAt(0):
                    case "5".charCodeAt(0):
                    case "6".charCodeAt(0):
                    case "7".charCodeAt(0):
                    case "8".charCodeAt(0):
                    case "9".charCodeAt(0):
                        try {
                            if (!e.altKey) { // Workspaces feature
                                var id = e.which - 48;
                                if (!e.shiftKey) { // retreive graph configuration from workspace
                                    if (workspaceGraphConfigs[id] != null) {
                                        onSwitchWorkspace(workspaceGraphConfigs, id)
                                    }
                                } else { // store configuration to workspace
                                    if (workspaceGraphConfigs[id]) {
                                        onSaveWorkspace(id, workspaceGraphConfigs[id].title);
                                    }
                                    else {
                                        onSaveWorkspace(id, "Unnamed");
                                    }
                                }
                            } else { // Bookmark Feature
                                        if (!e.shiftKey) { // retrieve time from bookmark
                                            if (bookmarkTimes[e.which-48] != null) {
                                                setCurrentBlackboxTime(bookmarkTimes[e.which-48]);
                                                invalidateGraph();
                                            }

                                        } else {// store time to bookmark
                                            // Special Case : Shift Alt 0 clears all bookmarks
                                            if(e.which==48) {
                                                bookmarkTimes = null;
                                                for(var i=1; i<=9; i++) {
                                                $('.bookmark-'+ i, statusBar).css('visibility', 'hidden' );
                                                }
                                        $('.bookmark-clear', statusBar).css('visibility', 'hidden' );
                                            } else {
                                                if(bookmarkTimes==null) bookmarkTimes = new Array();
                                        if (bookmarkTimes[e.which-48] == null) {
                                             bookmarkTimes[e.which-48] = currentBlackboxTime;                 // Save current time to bookmark
                                        } else {
                                             bookmarkTimes[e.which-48] = null;                                     // clear the bookmark
                                        }
                                        $('.bookmark-'+(e.which-48), statusBar).css('visibility', ((bookmarkTimes[e.which-48]!=null)?('visible'):('hidden')) );
                                        var countBookmarks = 0;
                                        for(var i=0; i<=9; i++) {
                                                countBookmarks += (bookmarkTimes[i]!=null)?1:0;
                                        }
                                        $('.bookmark-clear', statusBar).css('visibility', ((countBookmarks>0)?('visible'):('hidden')) );

                                            }
                                            invalidateGraph();
                                        }
                                }
                        } catch(e) {
                            console.log('Workspace feature not functioning');
                        }
                        e.preventDefault();
                    break;
                    case "Z".charCodeAt(0): // Ctrl-Z key to toggle between last graph config and current one - undo
                        try {
                            if(e.ctrlKey) {
                                if (lastGraphConfig != null) {
                                    newGraphConfig(lastGraphConfig);
                                }
                            } else {
                                    (graphZoom==GRAPH_MIN_ZOOM)?setGraphZoomLevel(null, true):setGraphZoomLevel(GRAPH_MIN_ZOOM, true);
                            }
                        } catch(e) {
                            console.log('Workspace toggle feature not functioning');
                        }
                        e.preventDefault();
                    break;

                    case "S".charCodeAt(0): // S key to toggle between last graph smooth and none
                        try {
                            if(!(shifted)) {
                                toggleOverrideStatus('graphSmoothOverride', 'has-smoothing-override' );
                                e.preventDefault();
                            } else if (e.altKey) {
                                makeScreenshot();
                            }
                        } catch(e) {
                            console.log('Smoothing override toggle feature not functioning');
                        }
                        e.preventDefault();
                    break;

                    case "X".charCodeAt(0): // S key to toggle between last graph smooth and none
                        try {
                            if(!(shifted)) {
                                toggleOverrideStatus('graphExpoOverride', 'has-expo-override' );
                                e.preventDefault();
                            }
                        } catch(e) {
                            console.log('Expo override toggle feature not functioning');
                        }
                        e.preventDefault();
                    break;

                    case "G".charCodeAt(0): // S key to toggle between last graph smooth and none
                        try {
                            if(!(shifted)) {
                                toggleOverrideStatus('graphGridOverride', 'has-grid-override' );
                                e.preventDefault();
                            }
                        } catch(e) {
                            console.log('Grid override toggle feature not functioning');
                        }
                        e.preventDefault();
                    break;

                    // Toolbar shortcuts
                    case " ".charCodeAt(0): // start/stop playback
                            logPlayPause();
                        e.preventDefault();
                    break;
                    case 37: // left arrow (normal scroll, shifted zoom out)
                        if (e.shiftKey) {
                            setGraphZoomLevel(graphZoom - 1 - ((e.altKey)?2:0), true);
                        } else {
                          logJumpBack(null, e.altKey);
                        }
                        e.preventDefault();
                    break;
                    case 39: // right arrow (normal scroll, shifted zoom in)
                        if (e.shiftKey) {
                            setGraphZoomLevel(graphZoom + 1 + ((e.altKey)?2:0), true);
                        } else {
                            logJumpForward(null, e.altKey);
                        }
                        e.preventDefault();
                    break;
                    case 33: // pgup - Scroll fast
                        logJumpBack(0.25 /* 25% */);
                        e.preventDefault();
                    break;
                    case 34: // pgdn - Scroll fast
                        logJumpForward(0.25 /* 25% */);
                        e.preventDefault();
                    break;
                    case 36: // home - goto start of log
                        logJumpStart();
                        e.preventDefault();
                    break;
                    case 35: // end - goto end of log
                        logJumpEnd();
                        e.preventDefault();
                    break;

                }
            }
        });

        $(video).on({
            loadedmetadata: updateCanvasSize,
            error: reportVideoError,
            loadeddata: videoLoaded
        });

        var percentageFormat = {
            to: function(value) {
                return value.toFixed(0) + "%";
            },
            from: function(value) {
                return parseFloat(value);
            }
        };

        $(".playback-rate-control")
            .noUiSlider({
                start: playbackRate,
                connect: false,
                step: PLAYBACK_RATE_STEP,
                range: {
                    'min': [ PLAYBACK_MIN_RATE ],
                    '50%': [ PLAYBACK_DEFAULT_RATE, PLAYBACK_RATE_STEP ],
                    'max': [ PLAYBACK_MAX_RATE, PLAYBACK_RATE_STEP ]
                },
                tooltips: percentageFormat,
                format: percentageFormat
            })
            .on("slide", function() {
                setPlaybackRate(parseFloat($(this).val()), false);
            })
            .dblclick(function() {
                setPlaybackRate(100, true);
            });

        $(".playback-rate-control .noUi-handle").text( playbackRate + '%');

        $(".graph-zoom-control")
            .noUiSlider({
                start: graphZoom,
                connect: false,
                step: 1,
                range: {
                    'min': GRAPH_MIN_ZOOM,
                    'max': GRAPH_MAX_ZOOM,
                },
                tooltips: true,
            })
            .on("slide", function() {
                const index = parseInt($(this).val());
                setGraphZoomLevel(index, false);
            })
            .dblclick(function() {
                setGraphZoomLevel(GRAPH_DEFAULT_ZOOM, true);
            });

        seekBar.onSeek = setCurrentBlackboxTime;

        function checkIfFileAsParameter() {
            let fullPath = null;
            // Chrome or opening a file association
            if ((typeof argv !== 'undefined') && (argv.length > 0)) {
                fullPath = argv[0];
            } else if (window.isNWjs()) {
                const gui = require('nw.gui');
                if (gui.App.argv.length > 0) {
                    fullPath = gui.App.argv[0];
                }
            }
            if (fullPath != null) {
                const filename = fullPath.replace(/^.*[\\\/]/, '');
                const file = new File(fullPath, filename);
                loadFiles([file]);
            }
        }
        checkIfFileAsParameter();

        // Shared logs: ?log=<url>&cli=<url> opens a blackbox log and, optionally,
        // its CLI dump, as linked by the "Open in Blackbox Explorer" button of the
        // log sharing sites. Only those sites (and a local test server) are
        // accepted; they allow the download with CORS.
        const SHARED_LOG_HOSTS = ['logs.rotorflight.org', 'logs.wingflight.org'];

        function sharedLogUrl(value) {
            let url;
            try {
                url = new URL(value);
            } catch (_e) {
                return null;
            }
            const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
            const allowed = local
                ? (url.protocol === 'http:' || url.protocol === 'https:')
                : (url.protocol === 'https:' && SHARED_LOG_HOSTS.includes(url.hostname));
            return allowed ? url : null;
        }

        // Downloads a shared file, reporting the bytes received so far and the
        // total. The log sites send logs gzip-compressed (the browser unpacks
        // them), so the real size comes from their X-Log-Size header rather
        // than Content-Length, which is the compressed size.
        async function fetchSharedFile(url, fallbackName, onProgress) {
            const response = await fetch(url, { credentials: 'omit' });
            if (!response.ok) {
                throw new Error(response.status === 404
                    ? 'it no longer exists. It may have been deleted, or its time ran out.'
                    : `the server answered ${response.status}.`);
            }
            const disposition = response.headers.get('Content-Disposition') || '';
            const match = disposition.match(/filename="([^"]+)"/);
            const total = Number(response.headers.get('X-Log-Size')) || 0;
            const chunks = [];
            let received = 0;
            if (response.body && response.body.getReader) {
                const reader = response.body.getReader();
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) {
                        break;
                    }
                    chunks.push(value);
                    received += value.length;
                    onProgress(received, total);
                }
            } else {
                chunks.push(await response.blob());
            }
            return new File(chunks, match ? match[1] : fallbackName);
        }

        function formatMegabytes(bytes) {
            return (bytes / 1048576).toFixed(1);
        }

        async function loadSharedLog() {
            const params = new URLSearchParams(window.location.search);
            if (!params.has('log')) {
                return;
            }
            const message = $("#loading-file-text");
            const logUrl = sharedLogUrl(params.get('log'));
            const cliUrl = params.has('cli') ? sharedLogUrl(params.get('cli')) : null;
            if (!logUrl || (params.has('cli') && !cliUrl)) {
                message.text(`Shared logs can only be opened from ${SHARED_LOG_HOSTS.join(' or ')}.`).show();
                return;
            }
            message.text('Downloading the shared log...').show();
            let shown = '';
            const progress = (received, total) => {
                const text = total >= received
                    ? `Downloading the shared log... ${formatMegabytes(received)} of ${formatMegabytes(total)} MB (${Math.floor(received * 100 / total)} %)`
                    : `Downloading the shared log... ${formatMegabytes(received)} MB`;
                if (text !== shown) {
                    shown = text;
                    message.text(text);
                }
            };
            try {
                // The CLI dump is small; fetch it alongside the log.
                const [log, cli] = await Promise.all([
                    fetchSharedFile(logUrl, 'shared.bbl', progress),
                    cliUrl ? fetchSharedFile(cliUrl, 'cli.txt', () => {}) : null,
                ]);
                loadFiles([log]);
                if (cli) {
                    loadLogFile(cli, true);
                }
            } catch (e) {
                message.text(`Could not open the shared log: ${e.message}`).show();
            }
        }
        loadSharedLog();

        // File extension association -- OS-level "open with" support, only meaningful for
        // the NW.js desktop build; there is no equivalent for a page running in a browser tab.
        function onOpenFileAssociation() {

            const gui = require('nw.gui');
            gui.App.on('open', function(path) {

                // All the windows opened try to open the new blackbox,
                // so we limit it to one of them, the first in the list for example
                const windows = chrome.app.window.getAll();

                const firstWindowId = windows[0].id;
                const currentWindowId = chrome.app.window.current().id;

                if (currentWindowId === firstWindowId) {

                    const filePathToOpenExpression = /.*"([^"]*)"$/;
                    const fileToOpen = path.match(filePathToOpenExpression);

                    if (fileToOpen.length > 1) {
                        const fullPathFile = fileToOpen[1];
                        createNewBlackboxWindow([fullPathFile]);
                    }
                }
            });

        }
        if (window.isNWjs()) {
            onOpenFileAssociation();
        }

        /* drag and drop support */

        var dragHighlightTimer;
        function clearDragHighlight() {
            clearTimeout(dragHighlightTimer);
            html.removeClass("is-dragging");
        }

        window.ondragover = function(e) {
            // prevent default behavior from changing page on dropped file
            // NOTE: ondrop events WILL NOT WORK if you do not "preventDefault" in the ondragover event!!
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            html.addClass('is-dragging');
            clearTimeout(dragHighlightTimer);
            dragHighlightTimer = setTimeout(clearDragHighlight, 150);
            return false;
        };

        window.ondrop = function(e) {
            e.preventDefault();
            clearDragHighlight();

            const item = e.dataTransfer.items[0];
            const entry = item && item.webkitGetAsEntry();
            if (entry?.isFile) {
              var file = e.dataTransfer.files[0];
              loadFiles([file]);
            }
            return false;
        };

    });
}

// Close the dropdowns if not clicking a decendant of the dropdown
$(document).click(function (e) {
    var p = $(e.target).closest(".dropdown");
    if (!p.length) {
        $(".dropdown").removeClass("open");
    }
});

// Boostrap's data API is extremely slow when there are a lot of DOM elements churning, don't use it
$(document).off('.data-api');

window.blackboxLogViewer = new BlackboxLogViewer();
