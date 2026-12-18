/* SPDX-License-Identifier: MIT
 * Account-free native PlayFab UI probe. Build standalone with MinGW x64 and -lgdi32.
 * Uses the real choose() and window procedure, never initializes an SDK. */
#include "../runtime-compat/playfab-session.c"

static unsigned failures, checks;
#define CHECK(x) do { ++checks; if (!(x)) { ++failures; printf("FAIL %s\n",#x); } } while (0)
typedef struct { unsigned kind; int button, result; BOOL confirm; } Case;
static const Case cases[]={
    {2,NC_LOCAL,2,FALSE}, {2,NC_CLOUD,1,FALSE}, {2,IDCANCEL,0,FALSE},
    {1,NC_RETRY,2,FALSE}, {1,NC_REVIEW,0,FALSE}, {1,NC_REVIEW,1,TRUE},
    {3,NC_RETRY,1,FALSE}, {4,NC_RETRY,1,FALSE}, {4,IDCANCEL,0,FALSE}
};
static HWND await_window(int id)
{
    for(int i=0;i<200;i++) {
        HWND w=FindWindowW(NULL,L"Nexus - Cloud saves");
        DWORD pid=0;
        if(w && GetWindowThreadProcessId(w,&pid) && pid==GetCurrentProcessId() &&
           IsWindowVisible(w) && GetDlgItem(w,id)) {
            GUITHREADINFO gui={0}; gui.cbSize=sizeof(gui);
            Sleep(150);
            CHECK(GetGUIThreadInfo(GetWindowThreadProcessId(w,NULL),&gui));
            CHECK(gui.hwndFocus==GetDlgItem(w,IDCANCEL));
            return w;
        }
        Sleep(25);
    }
    CHECK(FALSE);
    return NULL;
}
static DWORD WINAPI exercise(void *context)
{
    const Case *test=context;
    HWND win=await_window(test->button);
    if(!win) return 1;
    if(test->kind==1 || test->kind==2) {
        WCHAR title[64];
        GetDlgItemTextW(win,210,title,64); CHECK(!wcscmp(title,L"Local save"));
        GetDlgItemTextW(win,214,title,64); CHECK(!wcscmp(title,L"Cloud save"));
    }
    if(test->kind==2) {
        WCHAR label[96];
        GetDlgItemTextW(win,NC_CLOUD,label,96); CHECK(!wcscmp(label,L"Use cloud save"));
        GetDlgItemTextW(win,NC_LOCAL,label,96); CHECK(!wcscmp(label,L"Use local save"));
        CHECK(!GetDlgItem(win,213));
        CHECK(!!GetDlgItem(win,217)==(test->button==NC_CLOUD));
        if(test->button==IDCANCEL) {
            GetDlgItemTextW(win,211,label,96); CHECK(!wcscmp(label,L"Unknown date"));
            GetDlgItemTextW(win,212,label,96); CHECK(!wcscmp(label,L"Size not supplied"));
        }
    }
    if(test->button==IDCANCEL) PostMessageW(win,WM_KEYDOWN,VK_RETURN,0);
    else SendDlgItemMessageW(win,test->button,BM_CLICK,0,0);
    if(test->button==NC_REVIEW) {
        win=await_window(NC_ACK);
        if(!win) return 1;
        HWND replace=GetDlgItem(win,NC_REPLACE);
        CHECK(replace && !IsWindowEnabled(replace));
        SendMessageW(win,WM_COMMAND,MAKEWPARAM(NC_REPLACE,BN_CLICKED),(LPARAM)replace);
        CHECK(IsWindow(win));
        SendDlgItemMessageW(win,NC_ACK,BM_CLICK,0,0);
        CHECK(IsWindowEnabled(replace));
        if(test->confirm) SendMessageW(replace,BM_CLICK,0,0);
        else {
            SendDlgItemMessageW(win,NC_ACK,BM_CLICK,0,0);
            CHECK(!IsWindowEnabled(replace));
            PostMessageW(win,WM_CLOSE,0,0);
        }
    }
    return 0;
}
int main(void)
{
    for(unsigned i=0;i<sizeof(cases)/sizeof(cases[0]);i++) {
        Dialog d={0}; d.kind=cases[i].kind; d.error=E_FAIL; d.requiredBytes=5242880;
        d.local.time=i==2 ? -1 : 1796593320; d.local.totalBytes=i==2 ? 0 : 4362076;
        d.remote.time=i==1 ? 1796593321 : 1796593320; d.remote.totalBytes=3997696;
        HANDLE worker=CreateThread(NULL,0,exercise,(void*)&cases[i],0,NULL);
        if(!worker) return 1;
        int result=choose(&d);
        if(WaitForSingleObject(worker,6000)!=WAIT_OBJECT_0) return 1;
        CloseHandle(worker);
        CHECK(result==cases[i].result);
    }
    printf("CHECKS %u FAILURES %u\n",checks,failures);
    return failures!=0;
}
